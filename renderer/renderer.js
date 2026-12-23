/* App state, actions and event wiring. The HTML comes from views.js; clicks
   are routed by the `data-a` attribute to `actions` below. */
(function () {
"use strict";

const api = window.modManagerApi;
const V = globalThis.RendererViews;
const { formatVersionLabel } = globalThis.RendererFormat;
const $ = (id) => document.getElementById(id);

const stored = (key, allowed) => {
  const value = localStorage.getItem(key);
  return allowed.includes(value) ? value : allowed[0];
};

/** Everything the views read. */
const S = {
  // From the main process
  loaded: false,
  gameLocation: null,
  modsFolder: null,
  modsFolderOverride: null,
  unpackedAssetsPath: null,
  mods: [],
  conflicts: null,
  verbose: false,
  status: null, // get-install-status
  requirements: [],
  legacy: [],
  update: null,
  browse: { mods: null, loading: false, error: null },
  downloads: {}, // GameBanana mod id → { stage, value }
  // What the window shows
  page: "mine",
  query: "",
  filter: "all",
  sort: stored("sort", ["priority", "name", "on"]),
  view: stored("view", ["covers", "list"]),
  browseSort: "new",
  theme: stored("theme", ["dark", "auto", "light"]),
  dlg: null, // { kind, ... } see DIALOGS in views.js
  run: null, // install in progress or failed
  pinned: null, // mod ids in their current order, see pinOrder()
  log: [],
};

/* ── Rendering ───────────────────────────────────────────── */

/** Sets innerHTML only when it changed, so nothing flickers or reloads. */
function put(el, html) {
  if (el.renderedHtml === html) return;
  el.innerHTML = html;
  el.renderedHtml = html;
}

/**
 * GameBanana buttons live in their own slots. Progress only touches the bar and
 * its number: replacing the button would swallow a click on it.
 */
function renderGetButtons(root) {
  for (const slot of root.querySelectorAll("[data-get]")) {
    const g = S.browse.mods.find((m) => m.id === Number(slot.dataset.get));
    const progress = S.downloads[g.id];
    const shown = slot.querySelector(".busy");
    if (!progress || !shown) {
      put(slot, V.getButton(S, g, "big" in slot.dataset));
      continue;
    }
    const { label, filled } = V.downloadProgress(progress);
    shown.querySelector("i").style.transform = `scaleX(${filled})`;
    const text = shown.querySelector("span");
    if (text.textContent !== label) text.textContent = label;
  }
}

function renderShelf() {
  const el = $("shelf");
  const browsing = S.page === "browse";
  el.className = `shelf ${browsing ? "browse" : S.view === "list" ? "list" : ""}`;
  el.setAttribute("aria-label", browsing ? "GameBanana mods" : "Your mods");
  if (browsing) {
    put(el, V.browse(S));
    renderGetButtons(el);
    return;
  }
  // Switches are updated in place, so they slide instead of being redrawn.
  const html = V.library(S);
  const key = html.replace(/aria-checked="\w+"/g, "");
  if (el.renderedHtml !== key) {
    el.innerHTML = html;
    el.renderedHtml = key;
  }
  syncPriorities();
  for (const card of el.querySelectorAll("[data-mod]")) {
    const mod = V.modById(S, card.dataset.mod);
    card.classList.toggle("off", !mod.enabled);
    card.classList.toggle("broken", S.run?.bad === mod.id);
    card.querySelector(".sw").setAttribute("aria-checked", mod.enabled);
  }
}

/** Boxes keep what was typed even if saving failed; show the real value. */
function syncPriorities() {
  for (const el of document.querySelectorAll("[data-pri]")) {
    const mod = V.modById(S, el.dataset.pri);
    if (mod && el !== document.activeElement) el.value = mod.priority;
  }
}

/**
 * Keeps the shelf's order for a moment after a switch is clicked, so a second
 * click can't land on another mod that moved into its place.
 */
let pinTimer;
function pinOrder() {
  S.pinned = S.pinned || V.visibleMods(S).map((m) => m.id);
  clearTimeout(pinTimer);
  pinTimer = setTimeout(() => {
    unpinOrder();
    render();
  }, 1200);
}
function unpinOrder() {
  clearTimeout(pinTimer);
  S.pinned = null;
}

const dialogKey = (d) => [d.kind, d.id, d.key, d.n].join("|");

function renderDialog() {
  const el = $("dlg");
  if (!S.dlg) {
    if (el.open) el.close();
    el.renderedHtml = null;
    el.shown = null;
    return;
  }
  const key = dialogKey(S.dlg);
  const top = el.shown === key ? el.scrollTop : 0;
  const oldLog = $("logbox");
  const logTop = oldLog && oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight > 30 ? oldLog.scrollTop : null;
  el.className = V.WIDE_DIALOGS.has(S.dlg.kind) ? "wide" : "";
  put(el, V.dialog(S));
  renderGetButtons(el);
  el.shown = key;
  if (!el.open) el.showModal();
  el.scrollTop = top;
  const log = $("logbox");
  if (log) log.scrollTop = logTop ?? log.scrollHeight; // follows new lines unless scrolled up
}

/** Focus key of what opened the dialog; it gets focus back on closing. */
let openedFrom = null;

function restoreFocus(key) {
  const root = S.dlg ? $("dlg") : document;
  const find = (k) => root.querySelector(`[data-f="${CSS.escape(k)}"]`);
  // An unlocked mod's padlock is gone: go to its cover instead.
  const target = find(key) || (key.startsWith("k") && find(`a${key.slice(1)}`)) || (S.dlg && $("dlg"));
  if (target && target !== document.activeElement) target.focus({ preventScroll: true });
}

function render() {
  const closing = $("dlg").open && !S.dlg;
  const opening = S.dlg && !$("dlg").open;
  const focus = closing ? openedFrom : document.activeElement?.dataset?.f;
  if (closing) openedFrom = null;
  else if (opening) openedFrom = focus;
  const hasUpdate = Boolean(S.update?.hasRelease && !S.update.upToDate);
  $("setup").classList.toggle("dotted", hasUpdate);
  $("setup").dataset.tip = hasUpdate ? "An app update is available" : "Game, folders and app settings";
  put($("pages"), V.pages(S));
  put($("bar"), V.bar(S));
  renderShelf();
  put($("dock"), V.dock(S));
  renderDialog();
  if (closing && !focus) document.activeElement?.blur();
  // A dialog that just opened has put the focus on its first control.
  if (focus && !opening && document.activeElement?.dataset?.f !== focus) restoreFocus(focus);
  reattachMenu();
}

/** For bursts of progress messages: at most one render per frame. */
let renderQueued = false;
function renderSoon() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function show(dlg) {
  const before = S.dlg;
  S.dlg = dlg;
  if (before && before !== dlg) before.onClose?.();
  render();
  if (!dlg) processOpenedFiles();
}

let toastTimer;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  // A popover sits above an open <dialog>, but only if it's shown after it.
  if (el.matches(":popover-open")) el.hidePopover();
  el.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.hidePopover(), 3500);
}

const errorText = (error) =>
  String(error?.message || error).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, "");

/** Errors stay up until dismissed, then the previous dialog comes back. */
function fail(title, error) {
  const back = S.dlg?.kind === "message" ? S.dlg.back : S.dlg;
  const message = { kind: "message", title, text: errorText(error), back };
  S.dlg = message; // not show(): the previous dialog isn't finished
  render();
}

function applyTheme() {
  const dark = S.theme === "auto" ? matchMedia("(prefers-color-scheme: dark)").matches : S.theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

/* ── State from the main process ─────────────────────────── */

const STATE_KEYS = ["gameLocation", "modsFolder", "modsFolderOverride", "unpackedAssetsPath", "mods", "conflicts"];
/** Counts switches and locks clicked; `savedEdits` settles once all are saved. */
let edits = 0;
let savedEdits = Promise.resolve();
function trackEdit(saving) {
  edits++;
  savedEdits = Promise.allSettled([savedEdits, saving]);
  return saving;
}
let lastToggle = 0; // only its answer has the current overlaps
let applied = 0;

/**
 * Shows a library state. If a switch was clicked after `since`, the state may
 * not include it, so a new one is fetched instead.
 */
async function applyState(state, { keepFailure = false, since = edits } = {}) {
  if (since !== edits) return reload({ keepFailure });
  applied++;
  lastToggle++;
  // What failed may not apply to the changed library.
  if (S.run?.failed && !keepFailure) S.run = null;
  for (const key of STATE_KEYS) if (key in state) S[key] = state[key];
  S.mods = S.mods || [];
  S.loaded = true;
  render();
  refreshStatus();
}

async function reload(options) {
  for (;;) {
    await savedEdits;
    const before = [edits, applied].join();
    const state = await api.refreshMods();
    if (before === [edits, applied].join()) return applyState(state, options);
  }
}

let statusToken = 0;
async function refreshStatus() {
  const token = ++statusToken;
  const status = await api.getInstallStatus().catch(() => null);
  if (token !== statusToken) return S.status;
  S.status = status || { state: "unknown", changes: [], installedAt: null };
  render();
  return S.status;
}

async function refreshSetup() {
  const [requirements, setup] = await Promise.all([
    api.checkRequirements().catch(() => []),
    api.getSetupStatus().catch(() => null),
  ]);
  S.requirements = requirements;
  S.legacy = setup?.cleanup?.items || [];
  render();
}

async function loadBrowse(force) {
  if (S.browse.loading) return;
  S.browse.loading = true;
  S.browse.error = null;
  render();
  try {
    S.browse.mods = await api.listGameBanana(force);
  } catch (error) {
    S.browse.error = errorText(error);
    if (S.browse.mods) toast(S.browse.error);
  }
  S.browse.loading = false;
  render();
}

/** Runs one library change at a time; a second one meanwhile is refused. */
let busy = false;
const BUSY = "Finish the other change first";
async function exclusive(title, fn) {
  if (busy) return toast(BUSY);
  busy = true;
  try {
    await savedEdits;
    await fn(edits);
  } catch (error) {
    fail(title, error);
  } finally {
    busy = false;
    processOpenedFiles();
  }
}

/* ── Adding mod files ────────────────────────────────────── */

/** Files opened from Explorer, waiting for a dialog or install to finish. */
const openedFiles = [];

function processOpenedFiles() {
  if (!openedFiles.length || busy || S.dlg || installing() || !S.loaded) return;
  if (!S.modsFolder) return toast("Choose your game first, then the mod file will be added");
  addFile(openedFiles.shift());
}

/** Resolves true if the user confirms, false if the dialog closes any other way. */
function confirmAdd(info) {
  return new Promise((resolve) => {
    show({ kind: "add", info, confirm: () => resolve(true), onClose: () => resolve(false) });
  });
}

const addFile = (path) =>
  exclusive(path ? `Couldn't add ${path.split(/[\\/]/).pop()}` : "Couldn't add the mod", async (since) => {
    let result;
    if (path) {
      const info = await api.previewModFile(path);
      if (!(await confirmAdd(info))) return;
      result = await api.installModFromFile(path, { allowReinstall: info.status === "same" });
    } else {
      result = await api.installModFromZip();
      if (result.cancelled) return;
      if (result.action === "unchanged") {
        const info = {
          modFolderName: result.modFolderName,
          title: V.modById(S, result.modFolderName)?.title,
          version: result.incomingVersion,
          existingVersion: result.existingVersion,
          status: result.reason,
        };
        if (!(await confirmAdd(info)) || result.reason !== "same") return;
        result = await api.installModFromFile(result.zipPath, { allowReinstall: true });
      }
    }
    if (result.action === "unchanged") return;
    await applyState(result, { since });
    const title = V.modOrName(S, result.modFolderName).title;
    if (result.action === "updated") toast(`${title} updated to ${formatVersionLabel(result.incomingVersion)}`);
    else if (result.action === "reinstalled") toast(`${title} reinstalled`);
    else toast(`${title} added. Turn it on to use it`);
  });

/* ── Installing into the game ────────────────────────────── */

const installing = () => Boolean(S.run && !S.run.failed);
const pushLog = (text, error = false) => {
  for (const line of String(text).split(/\r?\n/)) if (line.trim()) S.log.push({ text: line, error });
  if (S.log.length > 10000) S.log.splice(0, S.log.length - 10000);
};

/** @returns {Promise<boolean>} whether it succeeded; failures show in the dock. */
async function install({ play = false, removing = false } = {}) {
  if (busy) toast(BUSY);
  if (busy || installing()) return false;
  const run = {
    step: "Starting",
    progress: 0,
    count: S.mods.filter((m) => m.enabled).length,
    play,
    removing: removing || !S.mods.some((m) => m.enabled),
    failed: false,
    bad: null,
  };
  S.log = [];
  S.run = run;
  show(null);
  try {
    await savedEdits;
    if (removing) await api.removeInstalledMods();
    else await api.packageAllMods(S.modsFolder);
    S.run = null;
    await refreshStatus();
    processOpenedFiles();
    return true;
  } catch (error) {
    run.failed = true;
    run.message = errorText(error);
    if (!S.log.some((l) => l.error)) pushLog(run.message, true);
    // A mod can only be at fault while building, before files are copied.
    // At 0 the build hadn't started.
    run.checking = !removing && run.progress > 0 && run.progress < 95;
    render();
    if (run.checking) {
      const found = await api.findBrokenMod().catch(() => null);
      run.checking = false;
      run.bad = found?.id || null;
      render();
    }
    refreshStatus();
    processOpenedFiles();
    return false;
  }
}

/** True from pressing Play until the launch animation ends. */
let launching = false;
async function launch() {
  if (launching) return;
  launching = true;
  try {
    await api.launchGame();
  } catch (error) {
    launching = false;
    return fail("Couldn't start the game", error);
  }
  setTimeout(() => {
    launching = false;
  }, 2500);
  const from = document.querySelector(".play").getBoundingClientRect();
  const el = document.createElement("div");
  el.className = "domain";
  el.setAttribute("role", "status");
  el.style.setProperty("--x", `${from.left + from.width / 2}px`);
  el.style.setProperty("--y", `${from.top + from.height / 2}px`);
  el.innerHTML = V.domain();
  el.addEventListener("animationend", (e) => e.target === el && el.remove());
  document.body.append(el);
}

async function installThenPlay() {
  if (await install({ play: true })) await launch();
}

async function removeMods(play) {
  if (!(await install({ removing: true, play }))) return;
  if (play) await launch();
  else toast("Mods removed from the game");
}

let checkingPlay = false;

/* ── Actions ─────────────────────────────────────────────── */

const PATH_ACTIONS = {
  exe: [api.changeGameLocation],
  mods: [api.setModsFolderOverride, api.clearModsFolderOverride],
  unpacked: [api.setUnpackedAssetsPath, api.clearUnpackedAssetsPath],
};

async function setAll(enable) {
  await exclusive("Couldn't change your mods", async (since) => {
    await applyState(await (enable ? api.enableAllMods() : api.disableAllMods()), { since });
    const kept = S.mods.filter((m) => m.enabled !== enable).length;
    toast(`All mods ${enable ? "on" : "off"}${kept ? `, except ${kept} locked` : ""}`);
  });
}

async function savePriority(mod, priority) {
  await exclusive("Couldn't change the priority", async (since) => {
    await applyState(await api.setModPriority(mod.fullPath, priority), { since });
    toast(`${mod.title} is now priority ${priority}`);
  });
  syncPriorities();
}

function copy(text) {
  navigator.clipboard.writeText(text).then(() => toast("Copied"), (error) => fail("Couldn't copy", error));
}

/** Each gets the clicked element's dataset, its mod (if any) and the element. */
const actions = {
  none() {},
  close() {
    const { kind, back } = S.dlg || {};
    if (kind === "wizard") api.completeSetupWizard().catch(() => {});
    show(back || null);
  },
  page({ v }) {
    unpinOrder();
    S.page = v;
    S.query = $("find").value = "";
    scrollTo(0, 0);
    render();
    if (v === "browse" && !S.browse.mods) loadBrowse(false);
  },
  filter({ v }) {
    unpinOrder();
    S.filter = v;
    render();
  },
  view() {
    S.view = S.view === "list" ? "covers" : "list";
    localStorage.setItem("view", S.view);
    render();
  },
  clear() {
    unpinOrder();
    S.query = $("find").value = "";
    S.filter = "all";
    render();
  },
  menu(_, mod, el) {
    openMenuBelow(V.modMenu(S, mod), el);
  },
  libraryMenu(_, _mod, el) {
    openMenuBelow(V.libraryMenu(S), el);
  },
  theme() {
    const order = ["auto", "light", "dark"];
    S.theme = order[(order.indexOf(S.theme) + 1) % 3];
    localStorage.setItem("theme", S.theme);
    applyTheme();
    render();
  },
  url: ({ url }) => api.openExternalUrl(url).catch((error) => fail("Couldn't open the page", error)),

  // Dialogs
  open: (_, mod) => show({ kind: "mod", id: mod.id }),
  overlaps: ({ id }) => show({ kind: "overlaps", id }),
  overlapType({ v }) {
    S.dlg.type = v;
    render();
  },
  duel: ({ k }) => show({ kind: "duel", key: k }),
  changes: () => show({ kind: "changes" }),
  log: () => show({ kind: "log" }),
  failure: () => show({ kind: "message", title: "Install failed", text: S.run?.message || "" }),
  remove: () => show({ kind: "remove", play: false }),
  setup() {
    show({ kind: "setup" });
    refreshSetup();
  },
  wizard({ n }) {
    show({ kind: "wizard", n: Number(n) });
    refreshSetup();
  },

  // One mod
  async toggle(_, mod) {
    const enabled = !mod.enabled;
    const id = ++lastToggle;
    pinOrder();
    mod.enabled = enabled;
    if (S.run?.failed) S.run = null;
    render();
    try {
      const { conflicts } = await trackEdit(api.setModEnabled(mod.id, enabled));
      if (conflicts && id === lastToggle) S.conflicts = conflicts;
    } catch (error) {
      const current = V.modById(S, mod.id);
      if (current) current.enabled = !enabled;
      fail("Couldn't change the mod", error);
    }
    refreshStatus();
  },
  async lock(_, mod) {
    const locked = !mod.locked;
    try {
      await trackEdit(api.setModLocked(mod.id, locked));
    } catch (error) {
      return fail("Couldn't change the lock", error);
    }
    const current = V.modById(S, mod.id);
    if (current) current.locked = locked;
    render();
    if (!S.dlg) toast(`${mod.title} ${locked ? `locked ${mod.enabled ? "on" : "off"}` : "unlocked"}`);
  },
  pick(_, mod) {
    const group = V.overlapGroups(S).find((g) => g.key === S.dlg.key);
    if (!group || (group.winner === mod.id && !group.tie)) return;
    const others = group.ids.filter((id) => id !== mod.id).map((id) => V.modOrName(S, id).priority || 0);
    savePriority(mod, Math.floor(Math.max(...others)) + 1);
  },
  async test(_, mod) {
    const dlg = { kind: "test", id: mod.id, result: null };
    show(dlg);
    try {
      dlg.result = await api.validateModJson(mod.fullPath);
    } catch (error) {
      if (S.dlg === dlg) {
        S.dlg = null;
        fail("Couldn't test the mod", error);
      }
      return;
    }
    render();
  },
  export: (_, mod) =>
    exclusive("Couldn't export the mod", async () => {
      const { cancelled, filePath } = await api.pickSaveJjkmodPath(mod.fullPath);
      if (cancelled) return;
      toast(`Exporting ${mod.title}`);
      await api.packageSingleMod(mod.fullPath, filePath);
      toast(`Saved ${filePath.split(/[\\/]/).pop()}`);
    }),
  manifest: (_, mod) =>
    exclusive("Couldn't create the manifest", async (since) => {
      const { created } = await api.createModManifest(mod.fullPath);
      if (created) await applyState(await api.refreshMods(), { since });
      toast(created ? "manifest.json created" : "This mod already has a manifest.json");
    }),
  folder: (_, mod) => api.openModFolder(mod.fullPath).catch((error) => fail("Couldn't open the folder", error)),
  copyPath: (_, mod) => copy(mod.fullPath),

  // Library
  add: () => addFile(null),
  addConfirm() {
    S.dlg.confirm();
    show(null);
  },
  allOn: () => setAll(true),
  allOff: () => setAll(false),
  refresh: () =>
    exclusive("Couldn't refresh", async (since) => {
      await applyState(await api.refreshMods(), { since });
      toast("Library refreshed");
    }),
  modsFolder: () => api.openModsFolder(S.modsFolder).catch((error) => fail("Couldn't open the folder", error)),

  // Game
  async play() {
    if (busy) return toast(BUSY);
    if (launching || checkingPlay) return;
    checkingPlay = true;
    let status;
    try {
      await savedEdits;
      status = await refreshStatus();
    } finally {
      checkingPlay = false;
    }
    if (status.state === "up-to-date") await launch();
    else if (!S.mods.some((m) => m.enabled)) show({ kind: "remove", play: true });
    else await installThenPlay();
  },
  async playRaw() {
    show(null);
    await launch();
  },
  async install() {
    if (!S.mods.some((m) => m.enabled) && V.canRemove(S)) return actions.remove();
    if (await install()) toast("Installed. Ready to play");
  },
  retry: () => (S.run.removing ? removeMods(S.run.play) : S.run.play ? installThenPlay() : actions.install()),
  async skipBad() {
    const { bad, play } = S.run;
    let off = false;
    await exclusive("Couldn't turn the mod off", async () => {
      await api.setModEnabled(bad, false);
      await reload();
      off = true;
    });
    if (!off) return;
    if (play) await installThenPlay();
    else await actions.install();
  },
  removeConfirm: () => removeMods(S.dlg.play),
  async verbose() {
    try {
      S.verbose = (await api.setVerboseOutput(!S.verbose)).verboseOutput;
      render();
    } catch (error) {
      fail("Couldn't save the setting", error);
    }
  },
  copyLog: () => copy(S.log.map((l) => l.text).join("\n")),

  // Setup
  path: ({ k }) =>
    exclusive("Couldn't change the location", async (since) => {
      const result = await PATH_ACTIONS[k][0]();
      if (result.cancelled) {
        if (result.error) throw new Error(result.error);
        return;
      }
      await applyState(result, { since });
      await refreshSetup();
    }),
  clearPath: ({ k }) => exclusive("Couldn't reset the location", async (since) => applyState(await PATH_ACTIONS[k][1](), { since })),
  requirement: ({ id }) =>
    exclusive("Couldn't install it", async () => {
      const requirement = S.requirements.find((r) => r.id === id);
      if (requirement?.url && !requirement.zipPath && !requirement.exePath) return api.openExternalUrl(requirement.url);
      S.requirements = await api.installRequirement(id);
      render();
      const ok = S.requirements.find((r) => r.id === id)?.installed === true;
      toast(ok ? `${requirement?.name || "It"} is installed` : "Still missing. Try again or check the game location");
    }),
  legacy() {
    const ids = [...$("dlg").querySelectorAll("[name=legacy]:checked")].map((el) => el.value);
    if (!ids.length) return toast("Tick a file first");
    show({ kind: "legacy", ids, back: S.dlg });
  },
  legacyConfirm() {
    const { ids, back } = S.dlg;
    show(back);
    return exclusive("Couldn't delete the files", async () => {
      const { errors } = await api.deleteLegacySetup(ids);
      await refreshSetup();
      if (errors?.length) throw new Error(errors.map((e) => (typeof e === "string" ? e : e.message || JSON.stringify(e))).join("\n"));
      toast("Old files deleted");
    });
  },

  // GameBanana
  browseOpen: ({ id }) => show({ kind: "browseItem", id: Number(id) }),
  browseRefresh: () => loadBrowse(true),
  cancelGet: ({ id }) => api.cancelGameBanana(Number(id)),
  async get({ id }) {
    const g = S.browse.mods.find((m) => m.id === Number(id));
    const files = V.usableFiles(g);
    const inDialog = S.dlg?.kind === "browseItem";
    if (files.length > 1 && !inDialog) return actions.browseOpen({ id });
    if (S.downloads[g.id]) return;
    const fileId = (inDialog && S.dlg.file) || files[0].id;
    S.downloads[g.id] = { stage: "start" };
    render();
    try {
      const result = await api.installGameBanana(g.id, fileId);
      delete S.downloads[g.id];
      if (result.cancelled) return toast("Cancelled");
      await reload({ keepFailure: true });
      toast(result.updated ? `${g.title} updated` : `${g.title} added. Turn it on in My mods`);
    } catch (error) {
      delete S.downloads[g.id];
      fail(`Couldn't get ${g.title}`, error);
    } finally {
      render();
    }
  },
};

/** Not while an install is reading the library. */
const BLOCKED_WHILE_INSTALLING = new Set([
  "toggle", "pick", "test", "export", "manifest", "add", "addConfirm", "allOn", "allOff", "refresh", "play", "playRaw",
  "install", "remove", "removeConfirm", "path", "clearPath", "requirement", "legacy", "legacyConfirm",
]);
const NEEDS_MODS_FOLDER = new Set(["add", "get", "allOn", "allOff", "refresh", "modsFolder", "remove"]);
const WAIT = "Wait for the install to finish";

function run(el) {
  const name = el.dataset.a;
  if (installing() && BLOCKED_WHILE_INSTALLING.has(name)) return toast(WAIT);
  if (!S.modsFolder && NEEDS_MODS_FOLDER.has(name)) return toast("Choose your game in Setup first");
  actions[name](el.dataset, V.modById(S, el.dataset.id), el);
}

/* ── Menus and tooltips ──────────────────────────────────── */

let menu = null; // { el, from }

function openMenu(items, x, y, from) {
  closeMenu();
  const el = document.createElement("div");
  el.className = "menu";
  el.setAttribute("role", "menu");
  el.innerHTML = V.menu(items);
  document.body.append(el);
  const box = el.getBoundingClientRect();
  el.style.left = `${Math.max(8, Math.min(x, innerWidth - box.width - 8))}px`;
  el.style.top = `${Math.max(8, Math.min(y, innerHeight - box.height - 8))}px`;
  menu = { el, from };
  from.setAttribute("aria-expanded", "true");
  const buttons = [...el.querySelectorAll("button")];
  buttons[0].focus({ preventScroll: true });
  el.addEventListener("keydown", (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) {
      e.preventDefault();
      buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      buttons.at(e.key === "Home" ? 0 : -1).focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      closeMenu(true);
    }
  });
}
function openMenuBelow(items, from) {
  const box = from.getBoundingClientRect();
  openMenu(items, box.right - 226, box.bottom + 6, from);
}
function closeMenu(refocus) {
  if (!menu) return;
  hideTip();
  const { el, from } = menu;
  menu = null;
  el.remove();
  from.setAttribute("aria-expanded", "false");
  if (refocus) from.focus({ preventScroll: true });
}

/** After a redraw: ties an open menu to the new copy of the button it came from. */
function reattachMenu() {
  if (!menu || menu.from.isConnected) return;
  const from = document.querySelector(`[data-f="${CSS.escape(menu.from.dataset.f)}"]`);
  if (!from) return closeMenu();
  menu.from = from;
  from.setAttribute("aria-expanded", "true");
}

let tip = null; // { el, target }
let tipTimer;
function hideTip() {
  clearTimeout(tipTimer);
  tip?.el?.remove();
  tip?.target.removeAttribute("aria-describedby");
  tip = null;
}
function showTip(target, delay) {
  if (tip?.target === target) return;
  hideTip();
  tip = { target, el: null };
  tipTimer = setTimeout(() => {
    if (!target.isConnected) return hideTip();
    const el = document.createElement("div");
    el.className = "tip";
    el.id = "tip";
    el.setAttribute("role", "tooltip");
    el.textContent = target.dataset.tip;
    (target.closest("dialog") || document.body).append(el);
    target.setAttribute("aria-describedby", "tip");
    tip.el = el;
    const at = target.getBoundingClientRect();
    const size = el.getBoundingClientRect();
    let x = at.left + (at.width - size.width) / 2;
    let y = at.top > size.height + 16 ? at.top - size.height - 9 : at.bottom + 9;
    if (target.closest(".menu")) {
      // Beside the menu, so it doesn't cover the other entries.
      x = at.left > size.width + 24 ? at.left - size.width - 16 : at.right + 16;
      y = at.top + (at.height - size.height) / 2;
    }
    el.style.left = `${Math.max(8, Math.min(x, innerWidth - size.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(y, innerHeight - size.height - 8))}px`;
  }, delay);
}

/* ── Events ──────────────────────────────────────────────── */

let pressedOn = null;
document.addEventListener("pointerdown", (e) => {
  pressedOn = e.target;
}, true);
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-a]");
  if (menu) {
    const inside = menu.el.contains(e.target);
    const reopening = el && el === menu.from;
    closeMenu(inside);
    if (reopening) return;
  }
  if (el) run(el);
  // The backdrop, but not a text selection that ended there.
  else if (e.target === $("dlg") && pressedOn === $("dlg")) actions.close();
});
document.addEventListener("contextmenu", (e) => {
  const card = e.target.closest("[data-mod]");
  if (!card || e.target.matches("input")) return;
  e.preventDefault();
  openMenu(V.modMenu(S, V.modById(S, card.dataset.mod)), e.clientX, e.clientY, card.querySelector(".more"));
});
document.addEventListener("change", (e) => {
  const el = e.target;
  if (el.id === "sort") {
    unpinOrder();
    S.sort = el.value;
    localStorage.setItem("sort", S.sort);
    render();
  } else if (el.id === "browseSort") {
    S.browseSort = el.value;
    render();
  } else if (el.name === "file") {
    S.dlg.file = Number(el.value);
    render();
  } else if (el.dataset.pri) {
    const mod = V.modById(S, el.dataset.pri);
    const text = el.value.trim();
    const valid = /^-?\d{1,9}$/.test(text);
    if (valid && Number(text) === mod.priority) return void (el.value = mod.priority);
    if (valid && !installing() && !busy) return savePriority(mod, Number(text));
    el.value = mod.priority;
    toast(valid ? WAIT : "Priority must be a whole number");
  }
});
document.addEventListener("toggle", (e) => {
  const key = e.target.dataset?.d;
  if (!key || !S.dlg || (S.dlg.open?.[key] || false) === e.target.open) return;
  S.dlg.open = { ...S.dlg.open, [key]: e.target.open };
  render();
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideTip();
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (step && e.target.matches("[role=radio]")) {
    e.preventDefault();
    const sides = [...e.target.parentElement.querySelectorAll("[role=radio]")];
    sides[(sides.indexOf(e.target) + step + sides.length) % sides.length].focus();
  }
  if (e.key === "/" && !e.ctrlKey && !e.altKey && !e.metaKey && !S.dlg && !e.target.matches("input")) {
    e.preventDefault();
    closeMenu();
    $("find").focus();
  }
});
$("find").addEventListener("input", (e) => {
  unpinOrder();
  S.query = e.target.value.trim().toLowerCase();
  render();
});
$("dlg").addEventListener("cancel", (e) => {
  e.preventDefault();
  actions.close();
});

document.addEventListener("pointerover", (e) => {
  const target = e.target.closest?.("[data-tip]");
  if (target) showTip(target, 400);
  else if (!tip?.target.matches(":focus-visible")) hideTip();
});
document.addEventListener("focusin", (e) => {
  const target = e.target.closest("[data-tip]");
  if (target?.matches(":focus-visible")) showTip(target, 250);
  else hideTip();
});
document.addEventListener("pointerdown", hideTip);
document.documentElement.addEventListener("pointerleave", hideTip);
addEventListener("blur", hideTip);
addEventListener("scroll", (e) => {
  hideTip();
  if (e.target === document) closeMenu();
}, { passive: true, capture: true });

// Covers that can't load fall back: own icon → scene → letter tile.
document.addEventListener("error", (e) => {
  const el = e.target;
  const cover = el.closest?.(".cover");
  if (!cover) return;
  el.remove();
  if (el.classList.contains("icon")) cover.classList.remove("own");
}, true);

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

api.onPackageProgress((message) => {
  if (message.type === "progress") {
    if (S.run) {
      if (message.step && message.step !== S.run.step) pushLog(message.step);
      S.run.step = message.step || S.run.step;
      S.run.progress = Number(message.progress) || S.run.progress;
    }
  } else if (message.type === "log") pushLog(message.message, message.stream === "error");
  else if (message.type === "error") pushLog(message.message, true);
  renderSoon();
});
api.onGameBananaProgress(({ modId, stage, value }) => {
  if (!S.downloads[modId]) return;
  S.downloads[modId] = { stage, value };
  renderSoon();
});
api.onOpenModFile((files) => {
  openedFiles.push(...files);
  processOpenedFiles();
});

/* ── Start ───────────────────────────────────────────────── */

async function start() {
  applyTheme();
  render();
  const state = await api.initApp();
  S.verbose = Boolean(state.verboseOutput);
  applyState(state);
  // Subscribed above; this returns files that launched the app.
  openedFiles.push(...((await api.notifyRendererReady().catch(() => [])) || []));
  if (state.configWarning) fail("Your settings file was damaged", state.configWarning);
  // Without a game the shelf already says what to do.
  if (state.error && state.setupWizardCompleted && !/^No game executable/.test(state.error)) fail("Couldn't load your mods", state.error);
  if (!state.setupWizardCompleted) {
    const wizard = { kind: "wizard", n: 1 };
    if (S.dlg) S.dlg.back = wizard;
    else show(wizard);
  }
  processOpenedFiles();
  refreshSetup();
  S.update = await api.checkAppUpdate().catch(() => null);
  render();
}
start().catch((error) => {
  S.loaded = true;
  fail("The app couldn't start", error);
});
})();
