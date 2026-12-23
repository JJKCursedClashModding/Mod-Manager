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
const { existsAsync, renameWithRetry } = require("./asyncUtils");

const GAME_ID = 20062; // Jujutsu Kaisen: Cursed Clash
const API = "https://gamebanana.com/apiv11";
const HEADERS = { "User-Agent": "JJK-CC-Mod-Manager" };
const REQUEST_TIMEOUT_MS = 20000;
const PER_PAGE = 50;
const MAX_PAGES = 4;
const CONCURRENCY = 6;
const CACHE_MS = 10 * 60 * 1000;
const MAX_ICON_BYTES = 512 * 1024; // modUtils ignores larger icons
/** Work folders inside the mods folder; never listed as mods. */
const WORK_DIR_PREFIX = ".jjkmm-";
/** A mod's old folder while its update is moved in: prefix + folder name. */
const BACKUP_PREFIX = `${WORK_DIR_PREFIX}old-`;

const ARCHIVE_EXT = /\.(zip|rar|7z)$/i;
const CONTENT_DIRS = new Set(["assets", "datatables", "parameters", "pak_assets", "scripts"]);

let cache = null; // { at, mods }

/* ── Reading the site ─────────────────────────────────────── */

function isGameBananaUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "gamebanana.com" || u.hostname.endsWith(".gamebanana.com"));
  } catch {
    return false;
  }
}

async function request(url, options = {}) {
  let res;
  try {
    res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options });
  } catch (error) {
    if (error && error.name === "AbortError") throw error;
    throw new Error("Couldn't reach GameBanana. Check your internet connection.");
  }
  if (!res.ok) throw new Error(`GameBanana answered with an error (${res.status}).`);
  if (!isGameBananaUrl(res.url)) throw new Error("GameBanana sent the request to another site.");
  return res;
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
  for (const file of files) {
    const rel = String(file).replace(/\\/g, "/").replace(/^(\.?\/)+/, "");
    if (!rel || rel.endsWith("/") || isIgnoredEntryPath(rel)) continue;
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
    const at = parts.findIndex((part) => CONTENT_DIRS.has(part.toLowerCase()));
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
  };
}

async function listMods({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.mods;
  const records = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = `_nPage=${page}&_nPerpage=${PER_PAGE}&${encodeURIComponent("_aFilters[Generic_Game]")}=${GAME_ID}`;
    const body = await (await request(`${API}/Mod/Index?${query}`)).json();
    records.push(...(body._aRecords || []));
    if (!body._aRecords?.length || body._aMetadata?._bIsComplete) break;
  }
  const mods = await mapLimit(records, CONCURRENCY, async (record) => {
    try {
      const profile = await (await request(`${API}/Mod/${record._idRow}/ProfilePage`)).json();
      const lists = new Map();
      for (const file of profile._aFiles || []) {
        // One unreadable listing only makes that file "open on GameBanana".
        const text = await request(`${API}/File/${file._idRow}/RawFileList`).then((r) => r.text(), () => "");
        lists.set(file._idRow, text.split(/\r?\n/));
      }
      return describeMod(record, profile, lists);
    } catch {
      return describeMod(record, null);
    }
  });
  cache = { at: Date.now(), mods };
  return mods;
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
  const res = await request(`https://gamebanana.com/dl/${file.id}`, { signal });
  const hash = crypto.createHash("md5");
  let received = 0;
  const meter = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length;
      if (received > file.size) return done(new Error("The download is larger than GameBanana says it should be."));
      hash.update(chunk);
      onProgress(received / file.size);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(dest), { signal });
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
    const data = Buffer.from(await (await request(mod.image, { signal })).arrayBuffer());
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
 * Puts `source` at `folder` in the library. The old folder is kept until the
 * new one is in place; if it can't be moved back after a failure, it stays
 * as a backup that cleanUpWorkFolders restores at the next start.
 */
async function replaceFolder(source, modsFolder, folder) {
  const target = path.join(modsFolder, folder);
  const backup = path.join(modsFolder, BACKUP_PREFIX + folder);
  const exists = await existsAsync(target);
  if (exists) {
    await fs.rm(backup, { recursive: true, force: true });
    await renameWithRetry(target, backup);
  }
  try {
    await renameWithRetry(source, target);
  } catch (error) {
    if (exists) {
      await renameWithRetry(backup, target).catch(() => {
        throw new Error("Windows blocked the update. Your old copy is safe and comes back when you restart the app.");
      });
    }
    throw error;
  }
  await fs.rm(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

/** Whether the app that made a work folder (".jjkmm-<pid>-…") still runs. */
function isOwnerRunning(name) {
  const pid = Number(/^\.jjkmm-(\d+)-/.exec(name)?.[1]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** At startup: clears downloads cut off by closing the app, and restores backups. */
async function cleanUpWorkFolders(modsFolder) {
  for (const name of await fs.readdir(modsFolder)) {
    if (!name.startsWith(WORK_DIR_PREFIX) || isOwnerRunning(name)) continue;
    const dir = path.join(modsFolder, name);
    const original = name.startsWith(BACKUP_PREFIX) && path.join(modsFolder, name.slice(BACKUP_PREFIX.length));
    if (original && !(await existsAsync(original))) await renameWithRetry(dir, original);
    else await fs.rm(dir, { recursive: true, force: true });
  }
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
  const work = await fs.mkdtemp(path.join(modsFolder, `${WORK_DIR_PREFIX}${process.pid}-`));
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
    await fs.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

module.exports = {
  listMods, installMod, replaceFolder, cleanUpWorkFolders, findModRoot, describeMod, htmlToText, safeFolderName, WORK_DIR_PREFIX,
};
