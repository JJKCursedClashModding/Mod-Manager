/**
 * GameBanana mod browser: lists the game's mods, downloads one and turns it
 * into a library mod.
 *
 * Most uploads are a bare .pak/.ucas/.utoc set in a .rar or .7z with no
 * manifest.json, so one is written from the GameBanana page.
 */
const fs = require("fs/promises");
const { createWriteStream } = require("fs");
const crypto = require("crypto");
const path = require("path");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { extractArchive, MAX_UNPACKED_BYTES } = require("./extractArchive");
const { readSetPriority, restorePriority } = require("./setModPriority");
const { isIgnoredEntryPath, isSafeModFolderName } = require("./installModFromZip");
const { existsAsync } = require("./asyncUtils");
const { makeWorkFolder, removeWorkFolder, replaceFolder } = require("./workFolders");

const GAME_ID = 20062; // Jujutsu Kaisen: Cursed Clash
const API = "https://gamebanana.com/apiv11";
const HEADERS = { "User-Agent": "JJK-CC-Mod-Manager" };
const REQUEST_TIMEOUT_MS = 20000;
const PER_PAGE = 50;
const MAX_PAGES = 4;
const CONCURRENCY = 6;
const CACHE_MS = 10 * 60 * 1000;
/** How long a list with mods that failed to load is kept. */
const PARTIAL_CACHE_MS = 60 * 1000;
/** A download that receives nothing for this long is given up. */
const STALL_MS = 30 * 1000;
const MAX_ICON_BYTES = 512 * 1024; // modUtils ignores larger icons
const ARCHIVE_EXT = /\.(zip|rar|7z)$/i;
const CONTENT_DIRS = new Set(["assets", "datatables", "parameters", "pak_assets", "scripts"]);

let cache = null; // { until, mods }
let loading = null; // the list being fetched; shared by everyone who asks

/* ── Reading the site ─────────────────────────────────────── */

function isGameBananaUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "gamebanana.com" || u.hostname.endsWith(".gamebanana.com"));
  } catch {
    return false;
  }
}

const TOO_SLOW = "GameBanana took too long to answer. Try again.";

async function open(url, signal) {
  let res;
  try {
    res = await fetch(url, { headers: HEADERS, signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("Couldn't reach GameBanana. Check your internet connection.");
  }
  if (!res.ok) throw new Error(`GameBanana answered with an error (${res.status}).`);
  if (!isGameBananaUrl(res.url)) throw new Error("GameBanana sent the request to another site.");
  return res;
}

/** Fetches a small resource whole. `type`: "json", "text" or "arrayBuffer". */
async function request(url, type, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const res = await open(url, signal ? AbortSignal.any([signal, timeout]) : timeout);
    return await res[type]();
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) throw new Error(TOO_SLOW);
    throw error;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** GameBanana descriptions are HTML; keep the text and its line breaks. */
function htmlToText(html) {
  return String(html ?? "")
    .replace(/<(br|\/p|\/li|\/h\d|\/div|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, code) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? all;
      const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/[ \t\r\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Finds the folder inside an archive that is the mod: one with a
 * manifest.json, else a full .pak/.ucas/.utoc set, else known mod content.
 *
 * @param {string[]} files  File paths in the archive.
 * @returns {{ root: string, hasManifest: boolean } | null}  null when there is
 *   no mod, or several equally good candidates.
 */
function findModRoot(files) {
  const manifests = new Set();
  const paks = new Map(); // "dir\0base" → extensions
  const content = new Set();
  const paths = files
    .map((file) => String(file).replace(/\\/g, "/").replace(/^(\.?\/)+/, ""))
    .filter((rel) => rel && !rel.endsWith("/") && !isIgnoredEntryPath(rel));
  // "Assets/assets/…": the outer folder only wraps the mod.
  const wrappers = new Set(paths.map((rel) => /^([^/]+)\/\1\//i.exec(rel)?.[1]).filter(Boolean));
  for (const rel of paths) {
    const parts = rel.split("/");
    const name = parts.pop().toLowerCase();
    const dir = parts.join("/");
    if (name === "manifest.json") manifests.add(dir);
    if (name === "assetregistry.json") content.add(dir);
    const pak = /^(.+)\.(pak|ucas|utoc)$/.exec(name);
    if (pak) {
      const key = `${dir}\0${pak[1]}`;
      if (!paks.has(key)) paks.set(key, new Set());
      paks.get(key).add(pak[2]);
    }
    const at = parts.findIndex((part, i) => CONTENT_DIRS.has(part.toLowerCase()) && !(i === 0 && wrappers.has(part)));
    if (at !== -1) content.add(parts.slice(0, at).join("/"));
  }
  const pakDirs = new Set([...paks].filter(([, exts]) => exts.size === 3).map(([key]) => key.split("\0")[0]));

  const depth = (dir) => (dir ? dir.split("/").length : 0);
  for (const dirs of [manifests, pakDirs, content]) {
    if (!dirs.size) continue;
    const min = Math.min(...[...dirs].map(depth));
    const top = [...dirs].filter((dir) => depth(dir) === min);
    return top.length === 1 ? { root: top[0], hasManifest: dirs === manifests } : null;
  }
  return null;
}

const SPOILER_TAG = /\s*[[(]\s*manga spoilers?\s*[\])]\s*/i;

/** Files worth looking into: current uploads in a format the manager unpacks. */
const isCandidate = (file) => !file._bIsArchived && ARCHIVE_EXT.test(file._sFile || "");

/** One mod as the renderer sees it. `profile` is null if its page failed to load. */
function describeMod(record, profile, fileLists = new Map()) {
  const rawName = String(record._sName || "Untitled");
  const image = record._aPreviewMedia?._aImages?.[0];
  const imageUrl = image ? `${image._sBaseUrl}/${image._sFile530 || image._sFile}` : null;
  const files = (profile?._aFiles || [])
    .filter((f) => !f._bIsArchived)
    .map((f) => ({
      id: Number(f._idRow),
      name: String(f._sFile || ""),
      note: htmlToText(f._sDescription),
      size: Number(f._nFilesize) || 0,
      md5: String(f._sMd5Checksum || "").toLowerCase(),
      flagged: Boolean(f._sAvResult && f._sAvResult !== "clean"),
      installable:
        ARCHIVE_EXT.test(f._sFile || "") &&
        f._nFilesize > 0 &&
        f._nFilesize <= MAX_UNPACKED_BYTES &&
        Boolean(findModRoot(fileLists.get(f._idRow) || [])),
    }));
  return {
    id: Number(record._idRow),
    title: rawName.replace(SPOILER_TAG, " ").trim() || rawName,
    author: String(record._aSubmitter?._sName || "Unknown"),
    description: htmlToText(profile?._sText),
    version: String(profile?._sVersion || record._sVersion || "").trim(),
    downloads: Number(profile?._nDownloadCount) || 0,
    likes: Number(record._nLikeCount) || 0,
    addedAt: Number(record._tsDateAdded) || 0,
    category: String(record._aRootCategory?._sName || ""),
    image: imageUrl && isGameBananaUrl(imageUrl) ? imageUrl : null,
    warning: SPOILER_TAG.test(rawName)
      ? "Manga spoilers"
      : record._bHasContentRatings || (record._sInitialVisibility && record._sInitialVisibility !== "show")
        ? "Sensitive content"
        : null,
    url: `https://gamebanana.com/mods/${Number(record._idRow)}`,
    files,
    unchecked: !profile, // its files aren't known; not the same as having none
  };
}

async function fetchMods() {
  const records = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = `_nPage=${page}&_nPerpage=${PER_PAGE}&${encodeURIComponent("_aFilters[Generic_Game]")}=${GAME_ID}`;
    const body = await request(`${API}/Mod/Index?${query}`, "json");
    records.push(...(body._aRecords || []));
    if (!body._aRecords?.length || body._aMetadata?._bIsComplete) break;
  }
  const mods = await mapLimit(records, CONCURRENCY, async (record) => {
    try {
      const profile = await request(`${API}/Mod/${record._idRow}/ProfilePage`, "json");
      const lists = new Map();
      for (const file of (profile._aFiles || []).filter(isCandidate)) {
        const text = await request(`${API}/File/${file._idRow}/RawFileList`, "text");
        lists.set(file._idRow, text.split(/\r?\n/));
      }
      return describeMod(record, profile, lists);
    } catch {
      return describeMod(record, null);
    }
  });
  const failed = mods.filter((mod) => mod.unchecked).length;
  if (failed && failed === mods.length) throw new Error("GameBanana isn't answering properly. Try again in a minute.");
  cache = { until: Date.now() + (failed ? PARTIAL_CACHE_MS : CACHE_MS), mods };
  return mods;
}

async function listMods({ force = false } = {}) {
  if (!force && cache && Date.now() < cache.until) return cache.mods;
  loading ??= fetchMods().finally(() => {
    loading = null;
  });
  return loading;
}

/* ── Installing ───────────────────────────────────────────── */

function safeFolderName(title, id) {
  const name = String(title)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .replace(/^[. ]+|[. ]+$/g, "");
  return isSafeModFolderName(name) ? name : `GameBanana ${id}`;
}

async function download(file, dest, { signal, onProgress }) {
  const stalled = new AbortController();
  const timer = setTimeout(() => stalled.abort(), STALL_MS);
  const either = AbortSignal.any([signal, stalled.signal]);
  const hash = crypto.createHash("md5");
  let received = 0;
  const meter = new Transform({
    transform(chunk, _encoding, done) {
      timer.refresh();
      received += chunk.length;
      if (received > file.size) return done(new Error("The download is larger than GameBanana says it should be."));
      hash.update(chunk);
      onProgress(received / file.size);
      done(null, chunk);
    },
  });
  try {
    const res = await open(`https://gamebanana.com/dl/${file.id}`, either);
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(dest), { signal: either });
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted) throw new Error("The download stopped. Check your internet connection and try again.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (received !== file.size || (file.md5 && hash.digest("hex") !== file.md5)) {
    throw new Error("The download was damaged. Try again.");
  }
}

/** Relative paths of every file under `root`. Links are refused. */
async function walk(root) {
  const entries = await fs.readdir(root, { withFileTypes: true, recursive: true });
  return entries.flatMap((entry) => {
    if (entry.isSymbolicLink()) throw new Error("The archive contains links, which mods can't use.");
    return entry.isFile() ? [path.relative(root, path.join(entry.parentPath, entry.name))] : [];
  });
}

/** Saves the mod's picture as its icon. Best effort: the app has fallbacks. */
async function saveIcon(mod, modDir, signal) {
  if (!mod.image) return undefined;
  try {
    const data = Buffer.from(await request(mod.image, "arrayBuffer", signal));
    const ext = path.extname(new URL(mod.image).pathname).toLowerCase();
    if (data.length > MAX_ICON_BYTES || !/^\.(png|jpe?g|webp|gif)$/.test(ext)) return undefined;
    await fs.writeFile(path.join(modDir, `icon${ext}`), data);
    return `icon${ext}`;
  } catch {
    return undefined;
  }
}

async function writeManifest(mod, modDir, signal) {
  const manifest = {
    title: mod.title,
    description: mod.description.split("\n\n")[0].replace(/\s+/g, " ").slice(0, 300),
    version: mod.version || "1.0.0",
    author: mod.author,
    url: mod.url,
    priority: 0,
    icon: await saveIcon(mod, modDir, signal),
  };
  await fs.writeFile(path.join(modDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Downloads one file of a mod into the library.
 *
 * @param {{ mod: object, fileId: number, modsFolder: string, findCurrentFolder: () => Promise<string|null>,
 *   signal: AbortSignal, onProgress: (p: { stage: string, value?: number }) => void,
 *   withLock: (fn: () => Promise<any>) => Promise<any> }} options
 *   `findCurrentFolder` gives the library folder this mod already has; it is replaced.
 * @returns {Promise<{ folder: string, updated: boolean }>}
 */
async function installMod({ mod, fileId, modsFolder, findCurrentFolder, signal, onProgress, withLock }) {
  const file = mod.files.find((f) => f.id === fileId);
  if (!file) throw new Error("That file isn't on GameBanana any more. Refresh the list.");
  if (!file.installable || file.flagged) throw new Error("This upload can't be installed by the manager.");

  // Inside the mods folder, so moving the result into place is a rename.
  const work = await makeWorkFolder(modsFolder);
  try {
    const archive = `download${path.extname(file.name).toLowerCase()}`;
    await download(file, path.join(work, archive), { signal, onProgress: (value) => onProgress({ stage: "download", value }) });
    onProgress({ stage: "unpack" });
    const unpacked = await extractArchive(work, archive, "files", signal);
    signal.throwIfAborted();
    const found = findModRoot(await walk(unpacked));
    if (!found) throw new Error("There is no mod in this download.");
    const modDir = path.join(unpacked, found.root);
    if (!found.hasManifest) await writeManifest(mod, modDir, signal);

    return await withLock(async () => {
      let folder = await findCurrentFolder();
      const updated = Boolean(folder);
      // An update keeps the priority the user chose.
      const priority = updated ? await readSetPriority(path.join(modsFolder, folder)) : null;
      signal.throwIfAborted();
      if (!updated) {
        const wrapper = found.hasManifest && found.root ? found.root.split("/").pop() : "";
        const base = isSafeModFolderName(wrapper) ? wrapper : safeFolderName(mod.title, mod.id);
        folder = base;
        // Never replace a folder that didn't come from this GameBanana mod.
        for (let n = 2; await existsAsync(path.join(modsFolder, folder)); n++) folder = `${base} (${n})`;
      }
      await replaceFolder(modDir, modsFolder, folder);
      await restorePriority(path.join(modsFolder, folder), priority);
      return { folder, updated };
    });
  } finally {
    await removeWorkFolder(work);
  }
}

module.exports = { listMods, installMod, findModRoot, describeMod, htmlToText, safeFolderName };
