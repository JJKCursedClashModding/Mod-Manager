const { BrowserWindow, dialog } = require("electron");
const fs = require("fs/promises");
const path = require("path");
const { GAME_EXE_NAME } = require("./constants");
const { updateConfig } = require("./config");
const { yieldToEventLoop, existsAsync } = require("./asyncUtils");
const { WORK_DIR_PREFIX, BACKUP_PREFIX } = require("./workFolders");
const { readJsonFile, parseManifestPriority } = require("./jsonUtils");

/** Dialogs belong to the app window, so it can't be clicked behind them. */
function showDialog(method, options) {
  const parent = BrowserWindow.getAllWindows()[0];
  return parent ? dialog[method](parent, options) : dialog[method](options);
}

async function pickGameLocation(defaultStartDir) {
  const result = await showDialog("showOpenDialog", {
    title: `Select ${GAME_EXE_NAME}`,
    properties: ["openFile"],
    filters: [{ name: "Executable", extensions: ["exe"] }],
    defaultPath: defaultStartDir,
  });

  if (result.canceled || !result.filePaths[0]) {
    return null;
  }

  const selected = result.filePaths[0];
  if (path.basename(selected) !== GAME_EXE_NAME) {
    throw new Error(`Please select "${GAME_EXE_NAME}".`);
  }

  return selected;
}

async function pickFolder(title) {
  const result = await showDialog("showOpenDialog", {
    title,
    properties: ["openDirectory"],
  });

  if (result.canceled || !result.filePaths[0]) {
    return null;
  }

  return result.filePaths[0];
}

async function pickZipFile() {
  const result = await showDialog("showOpenDialog", {
    title: "Select mod file",
    properties: ["openFile"],
    filters: [
      { name: "Mod packages", extensions: ["jjkmod", "zip"] },
      { name: "Zip archive", extensions: ["zip"] },
    ],
  });

  if (result.canceled || !result.filePaths[0]) {
    return null;
  }

  return result.filePaths[0];
}

/**
 * Asks the user where to save a packaged `.jjkmod` file.
 *
 * @param {string} suggestedPath  Pre-filled save path (must end in `.jjkmod`).
 * @returns {Promise<string|null>}  Chosen absolute path, or null when cancelled.
 */
async function pickSaveJjkmodPath(suggestedPath) {
  const result = await showDialog("showSaveDialog", {
    title: "Save mod package",
    defaultPath: suggestedPath,
    filters: [{ name: "JJK mod package", extensions: ["jjkmod"] }],
    properties: ["showOverwriteConfirmation"],
  });

  if (result.canceled || !result.filePath) {
    return null;
  }

  return result.filePath;
}

async function ensureDirectory(dirPath) {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function findModsFolder(gameExePath) {
  const candidate = path.resolve(path.dirname(gameExePath), "../../Content/Mods");
  await fs.mkdir(candidate, { recursive: true });
  return candidate;
}

/** Same base as mod workspace: exe dir → ../../Content/… */
function resolveGamePaksModsDir(gameExePath) {
  if (!gameExePath || typeof gameExePath !== "string") {
    return null;
  }
  return path.resolve(path.dirname(gameExePath), "../../Content/Paks/~mods");
}

/**
 * Game `scripts/` dir next to the exe (Ultimate ASI Loader plugin dir).
 * Mod `scripts/` contents are deployed here (ASI/DLLs + sidecars).
 */
function resolveGameScriptsDir(gameExePath) {
  if (!gameExePath || typeof gameExePath !== "string") {
    return null;
  }
  return path.resolve(path.dirname(gameExePath), "scripts");
}

async function copyPackagedIoStoreToGamePaksMods(gameExePath, outputDir, ioBase, reporter) {
  const destDir = resolveGamePaksModsDir(gameExePath);
  if (!destDir) {
    reporter?.({
      type: "log",
      stream: "stdout",
      message: "No game executable path set; skipped copy to Content/Paks/~mods.",
    });
    return null;
  }
  const names = [`${ioBase}.pak`, `${ioBase}.utoc`, `${ioBase}.ucas`];
  for (const name of names) {
    const src = path.join(outputDir, name);
    if (!(await existsAsync(src))) {
      throw new Error(`Expected output file missing after packaging: ${src}`);
    }
  }
  await fs.mkdir(destDir, { recursive: true });
  for (const name of names) {
    const src = path.join(outputDir, name);
    const dest = path.join(destDir, name);
    await fs.copyFile(src, dest);
    reporter?.({ type: "log", stream: "stdout", message: `Copied ${name} → ${dest}` });
  }
  return destDir;
}

async function resolveModsFolder(gameLocation, modsFolderOverride) {
  if (modsFolderOverride && (await ensureDirectory(modsFolderOverride))) {
    return modsFolderOverride;
  }

  if (!gameLocation) {
    return null;
  }

  return findModsFolder(gameLocation);
}

function manifestVersionFromParsed(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return undefined;
  }
  const v = parsed.version;
  if (typeof v === "string" && v.trim()) {
    return v.trim();
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    return String(v);
  }
  return undefined;
}

async function readModManifestJson(modPath, folderName) {
  const manifestPath = path.join(modPath, "manifest.json");
  try {
    const parsed = await readJsonFile(manifestPath); // tolerates a UTF-8 BOM
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { title: folderName, description: "No description", version: undefined, priority: 0, icon: undefined };
    }
    const title =
      typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : folderName;
    const description =
      typeof parsed.description === "string" && parsed.description.trim()
        ? parsed.description.trim()
        : "No description";
    // Shared with validateModJson: numeric strings ("10") are coerced.
    const priority = parseManifestPriority(parsed.priority).value;
    const rawIcon = parsed.icon;
    const icon = typeof rawIcon === "string" && rawIcon.trim() ? rawIcon.trim() : undefined;
    return { title, description, version: manifestVersionFromParsed(parsed), priority, icon };
  } catch {
    return { title: folderName, description: "No description", version: undefined, priority: 0, icon: undefined };
  }
}

/** Identifies a folder on disk: a deleted and re-created folder gets a new one. */
async function folderIdentity(dir) {
  const stat = await fs.stat(dir, { bigint: true }).catch(() => null);
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

/**
 * Which folders of the library came from GameBanana. A record only counts
 * while its folder is the very one that was installed, not another mod that
 * now has the same name (or the same name in another mods folder).
 *
 * @returns {Promise<Map<string, { modId: number, fileId: number }>>}
 */
async function gameBananaLinks(config, modsFolder) {
  const links = new Map();
  for (const [id, { modId, fileId, folder }] of Object.entries(config.gamebananaMods || {})) {
    if (folder && folder === (await folderIdentity(path.join(modsFolder, id)))) links.set(id, { modId, fileId });
  }
  return links;
}

const isWorkDir = (name) => name.startsWith(WORK_DIR_PREFIX);

async function listModDirectoryNames(modsFolder) {
  const entries = await fs.readdir(modsFolder, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && !isWorkDir(e.name)).map((e) => e.name);
}

/** Every mod in the library, also one whose folder is just being replaced. */
async function listLibraryIds(modsFolder) {
  const entries = await fs.readdir(modsFolder, { withFileTypes: true });
  const names = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  return [
    ...new Set(
      names
        .map((name) => (name.startsWith(BACKUP_PREFIX) ? name.slice(BACKUP_PREFIX.length) : name))
        .filter((name) => !isWorkDir(name)),
    ),
  ];
}

/**
 * Whitelist: only mods in enabledMods are on. New installs default to [] (all off).
 * Migrates legacy disabledMods once into enabledMods.
 *
 * Mods that left the library are dropped from the config. One whose folder is
 * being replaced right now stays on in the config, but isn't returned.
 */
async function syncEnabledModsWithConfig(config, modsFolder) {
  const derive = async (cfg) => {
    const modIds = await listLibraryIds(modsFolder);
    const idSet = new Set(modIds);
    let enabledList;
    let changed = false;
    if (Array.isArray(cfg.enabledMods)) {
      enabledList = cfg.enabledMods.filter((id) => idSet.has(id));
      if (enabledList.length !== cfg.enabledMods.length) changed = true;
    } else if (Array.isArray(cfg.disabledMods)) {
      const disabled = new Set(cfg.disabledMods);
      enabledList = modIds.filter((id) => !disabled.has(id));
      changed = true;
    } else {
      enabledList = [];
      changed = true;
    }
    const sorted = [...enabledList].sort((a, b) => a.localeCompare(b));
    if (JSON.stringify(cfg.enabledMods) !== JSON.stringify(sorted)) changed = true;
    return { sorted, changed };
  };

  let { sorted, changed } = await derive(config);
  if (changed) {
    // Re-derive (folders too) inside the serialized update so a toggle or a
    // new mod that landed after `config` was read is not overwritten.
    await updateConfig(async (latest) => {
      const next = await derive(latest);
      sorted = next.sorted;
      if (!next.changed) return false;
      delete latest.disabledMods;
      latest.enabledMods = next.sorted;
      return latest;
    });
  }
  const present = new Set(await listModDirectoryNames(modsFolder));
  delete config.disabledMods;
  config.enabledMods = sorted.filter((id) => present.has(id));
  return config.enabledMods;
}

/**
 * Enabled list after "Turn all on" / "Turn all off": locked mods keep the
 * state they have.
 */
function bulkEnabledMods(modIds, { enabledMods = [], lockedMods = [] }, enable) {
  const enabled = new Set(enabledMods);
  const locked = new Set(lockedMods);
  return modIds.filter((id) => (locked.has(id) ? enabled.has(id) : enable)).sort((a, b) => a.localeCompare(b));
}

async function modRootHasMatchingPakUtocUcas(modPath) {
  const entries = await fs.readdir(modPath, { withFileTypes: true });
  const byBase = new Map();
  for (const e of entries) {
    if (!e.isFile()) {
      continue;
    }
    const ext = path.extname(e.name).toLowerCase();
    if (ext !== ".pak" && ext !== ".utoc" && ext !== ".ucas") {
      continue;
    }
    const base = e.name.slice(0, -ext.length);
    const baseKey = process.platform === "win32" ? base.toLowerCase() : base;
    if (!byBase.has(baseKey)) {
      byBase.set(baseKey, new Set());
    }
    byBase.get(baseKey).add(ext);
  }
  for (const exts of byBase.values()) {
    if (exts.has(".pak") && exts.has(".utoc") && exts.has(".ucas")) {
      return true;
    }
  }
  return false;
}

async function computeModChecklist(modPath) {
  const [registry, packages, assets, datatables, parameters, pakAssets, scripts] = await Promise.all([
    existsAsync(path.join(modPath, "AssetRegistry.json")),
    modRootHasMatchingPakUtocUcas(modPath),
    ensureDirectory(path.join(modPath, "assets")),
    ensureDirectory(path.join(modPath, "datatables")),
    ensureDirectory(path.join(modPath, "parameters")),
    ensureDirectory(path.join(modPath, "pak_assets")),
    ensureDirectory(path.join(modPath, "scripts")),
  ]);
  return { registry, packages, assets, datatables, parameters, pakAssets, scripts };
}

const ICON_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};
const MAX_ICON_BYTES = 512 * 1024;
/** Icon data-URL cache: absolute path → { mtimeMs, size, dataUrl|null }. */
const iconCache = new Map();

/**
 * Resolves a manifest `icon` value (path relative to the mod folder) to a
 * data URL for the renderer. Returns null when missing/invalid/too large.
 * Results are cached by file mtime so repeat scans cost no I/O.
 */
async function resolveModIconDataUrl(modPath, iconRel) {
  if (!iconRel || typeof iconRel !== "string") return null;
  const rel = iconRel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!rel) return null;
  const root = path.resolve(modPath);
  const abs = path.resolve(modPath, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null; // escape attempt
  const mime = ICON_MIME_BY_EXT[path.extname(abs).toLowerCase()];
  if (!mime) return null;
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_ICON_BYTES) return null;
  const cached = iconCache.get(abs);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.dataUrl;
  }
  try {
    const buf = await fs.readFile(abs);
    if (buf.length > MAX_ICON_BYTES) {
      iconCache.set(abs, { mtimeMs: stat.mtimeMs, size: stat.size, dataUrl: null });
      return null;
    }
    const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
    iconCache.set(abs, { mtimeMs: stat.mtimeMs, size: stat.size, dataUrl });
    return dataUrl;
  } catch {
    return null;
  }
}

async function loadMods(modsFolder, enabledMods = []) {
  const entries = await fs.readdir(modsFolder, { withFileTypes: true });
  const mods = [];
  const enabledSet = new Set(enabledMods);

  let loaded = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || isWorkDir(entry.name)) {
      continue;
    }

    const modPath = path.join(modsFolder, entry.name);
    const checklist = await computeModChecklist(modPath);
    const details = await readModManifestJson(modPath, entry.name);
    const icon = await resolveModIconDataUrl(modPath, details.icon);
    // Keep the main loop responsive for large libraries.
    if (++loaded % 10 === 0) await yieldToEventLoop();
    mods.push({
      id: entry.name,
      folderName: entry.name,
      fullPath: modPath,
      title: details.title,
      description: details.description,
      version: details.version,
      priority: details.priority ?? 0,
      enabled: enabledSet.has(entry.name),
      checklist,
      iconFile: details.icon || null,
      icon,
    });
  }

  // UI order: highest priority first; ties broken alphabetically by title.
  return mods.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.title.localeCompare(b.title);
  });
}

async function loadModsStateFromConfig(config, opts = {}) {
  const { emptyConflicts, getConflicts } = require("./conflicts");
  const gameLocation = config.gameExePath || config.gameLocation || null;
  const modsFolderOverride = config.modsFolderOverride || null;
  const unpackedAssetsPath = config.unpackedAssetsPath || null;
  if (!gameLocation) {
    return {
      gameLocation: null,
      modsFolder: null,
      modsFolderOverride,
      unpackedAssetsPath,
      mods: [],
      conflicts: emptyConflicts(),
      error: "No game executable configured.",
    };
  }

  const modsFolder = await resolveModsFolder(gameLocation, modsFolderOverride);
  if (!modsFolder) {
    return {
      gameLocation,
      modsFolder: null,
      modsFolderOverride,
      unpackedAssetsPath,
      mods: [],
      conflicts: emptyConflicts(),
      error: "Could not find a mods folder relative to the selected game path.",
    };
  }

  const enabledMods = await syncEnabledModsWithConfig(config, modsFolder);
  const mods = await loadMods(modsFolder, enabledMods);
  const locked = new Set(Array.isArray(config.lockedMods) ? config.lockedMods : []);
  for (const mod of mods) {
    mod.locked = locked.has(mod.id);
  }
  for (const [id, link] of await gameBananaLinks(config, modsFolder)) {
    const mod = mods.find((m) => m.id === id);
    if (mod) mod.gamebanana = link;
  }
  let conflicts = emptyConflicts();
  try {
    conflicts = await getConflicts(mods, { rescan: Boolean(opts.rescanConflicts) });
  } catch {
    conflicts = emptyConflicts(); // overlap check is advisory — never break state loads
  }
  return {
    gameLocation,
    modsFolder,
    modsFolderOverride,
    unpackedAssetsPath,
    mods,
    conflicts,
    error: null,
  };
}

module.exports = {
  pickGameLocation,
  pickFolder,
  pickZipFile,
  pickSaveJjkmodPath,
  ensureDirectory,
  findModsFolder,
  resolveGamePaksModsDir,
  resolveGameScriptsDir,
  copyPackagedIoStoreToGamePaksMods,
  resolveModsFolder,
  readModManifestJson,
  listModDirectoryNames,
  listLibraryIds,
  syncEnabledModsWithConfig,
  bulkEnabledMods,
  folderIdentity,
  gameBananaLinks,
  loadMods,
  loadModsStateFromConfig,
};
