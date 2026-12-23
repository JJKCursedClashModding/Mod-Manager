/* HTML for every part of the window, built from the app state `S` (see
   renderer.js). Pure functions, shared with tests (CommonJS).

   Attributes the event code in renderer.js reads:
     data-a   action to run        data-id  mod the action is about
     data-f   focus key: focus returns here after a re-render
     data-tip tooltip text         data-d   remembers if a <details> is open */
(function () {
"use strict";

const inNode = typeof module !== "undefined" && module.exports;
const { formatVersionLabel } = inNode ? require("./format") : globalThis.RendererFormat;
const { pickScene } = inNode ? require("./scenes") : globalThis.RendererScenes;

const CONTENT_LABELS = {
  datatables: "Tables",
  parameters: "Parameters",
  assets: "Assets",
  pakAssets: "Pak files",
  scripts: "Scripts",
  registry: "Registry",
  packages: "Packages",
};
/** Overlap types: chip label, then what one and several of them are called. */
const OVERLAP_TYPES = {
  datatable: ["Tables", "table value", "table values"],
  parameter: ["Parameters", "parameter", "parameters"],
  asset: ["Assets", "file", "files"],
  pakAsset: ["Pak files", "pak file", "pak files"],
  scripts: ["Scripts", "script", "scripts"],
  registry: ["Registry", "registry entry", "registry entries"],
  prebuilt: ["Packages", "package", "packages"],
};
const CHANGE_LABELS = { added: "Will be added", removed: "Will be removed", changed: "Files or priority changed" };
const MAX_EXACT_VALUES = 100;
const MAX_LOG_LINES = 2000;
const MAX_SHORT_DESCRIPTION = 200;

/* ── Small helpers ───────────────────────────────────────── */

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const firstLetter = (text) => esc(([...text.trim()][0] || "").toUpperCase());
const version = (v) => esc(formatVersionLabel(v));
const modById = (S, id) => S.mods.find((m) => m.id === id);
/** A mod that may have left the library since (e.g. "will be removed"). */
const modOrName = (S, id) => modById(S, id) || { id, title: id };
const description = (mod) => (mod.description === "No description" ? "" : mod.description || "");
const joinNames = (names) => (names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

function button(label, action, { data = "", cls = "", tip = "", focus = "" } = {}) {
  return `<button class="btn ${cls}" data-a="${action}" data-f="${action}${esc(focus)}" ${data} ${tip ? `data-tip="${esc(tip)}"` : ""}>${label}</button>`;
}
const forMod = (mod) => `data-id="${esc(mod.id)}"`;
const DONE = '<button class="btn end" data-a="close" data-f="close">Done</button>';
const row = (title, text = "", control = "") =>
  `<div class="row"><div><b>${title}</b>${text ? `<p>${text}</p>` : ""}</div>${control}</div>`;
const toggle = (action, checked, label, data, focus) =>
  `<button class="sw" role="switch" aria-checked="${Boolean(checked)}" aria-label="${esc(label)}" data-a="${action}" ${data} data-f="${esc(focus)}"></button>`;
const details = (S, key, summary, body) =>
  `<details data-d="${key}" ${S.dlg.open?.[key] ? "open" : ""}><summary data-f="sum${key}">${summary}</summary>${body}</details>`;

const DOTS =
  '<svg width="18" height="4" fill="currentColor" aria-hidden="true"><circle cx="2" cy="2" r="2"/><circle cx="9" cy="2" r="2"/><circle cx="16" cy="2" r="2"/></svg>';
const PADLOCK =
  '<svg width="16" height="18" viewBox="0 0 14 16" aria-hidden="true"><path d="M3.5 7V4.500a3.500 3.500 0 0 1 7 0V7" fill="none" stroke="currentColor" stroke-width="2"/><rect y="6.500" width="14" height="9.500" rx="2" fill="currentColor"/></svg>';
const CLASH =
  '<svg class="clash" viewBox="0 0 84 300" aria-hidden="true"><path fill="#e0142f" d="M58 0L20 96l20 6L6 196l24 4-14 100 58-128-26-6 32-84-26-4z"/><path fill="#0d0a14" d="M54 28L30 92l20 6-32 90 22 4-8 60 30-78-26-6 32-78-26-4z"/></svg>';

/**
 * A mod's cover: its own icon shown whole over a blurred scene, or just the
 * scene. renderer.js drops images that fail to load, down to the letter tile.
 */
function cover(mod) {
  return `<span class="cover ${mod.icon ? "own" : ""}" data-letter="${firstLetter(mod.title || mod.id)}"><img class="scene" src="./assets/scenes/${pickScene(mod)}.webp" alt="" draggable="false" loading="lazy">${mod.icon ? `<img class="icon" src="${esc(mod.icon)}" alt="" draggable="false">` : ""}</span>`;
}

/* ── Overlaps ────────────────────────────────────────────── */

/**
 * Overlaps grouped by the set of mods involved. `ids` is winner first; the
 * same mods always have the same winner because it only depends on priority.
 */
function overlapGroups(S, onlyId) {
  const groups = new Map();
  for (const conflict of S.conflicts?.conflicts || []) {
    const ids = conflict.mods.map((m) => m.id).reverse();
    if (onlyId && !ids.includes(onlyId)) continue;
    const key = [...ids].sort().join("|"); // "|" can't be in a folder name
    if (!groups.has(key)) groups.set(key, { key, ids, winner: conflict.winnerId, tie: false, items: [] });
    const group = groups.get(key);
    group.tie = group.tie || conflict.tie;
    group.items.push(conflict);
  }
  return [...groups.values()];
}

/** "3 table values in ActionTable and 1 file" */
function overlapSummary(items) {
  const byType = new Map();
  for (const item of items) {
    if (!byType.has(item.type)) byType.set(item.type, []);
    byType.get(item.type).push(item);
  }
  return joinNames(
    [...byType].map(([type, list]) => {
      const [, one, many] = OVERLAP_TYPES[type] || ["", type, type];
      const tables = new Set(list.map((item) => item.table).filter(Boolean));
      const where = type === "datatable" && tables.size === 1 ? ` in ${esc([...tables][0])}` : "";
      return `${list.length} ${list.length === 1 ? one : many}${where}`;
    }),
  );
}

/* ── Library ─────────────────────────────────────────────── */

const sorters = {
  name: (a, b) => a.title.localeCompare(b.title),
  priority: (a, b) => b.priority - a.priority || sorters.name(a, b),
  on: (a, b) => b.enabled - a.enabled || sorters.priority(a, b),
};
function visibleMods(S) {
  // Just after a switch is clicked: nothing moves under the pointer.
  if (S.pinned) return S.pinned.map((id) => modById(S, id)).filter(Boolean);
  return S.mods
    .filter((m) => S.filter === "all" || m.enabled === (S.filter === "on"))
    .filter((m) => !S.query || `${m.title} ${m.id} ${description(m)}`.toLowerCase().includes(S.query))
    .sort(sorters[S.sort] || sorters.priority);
}

const useSwitch = (mod, label = mod.title) => toggle("toggle", mod.enabled, label, forMod(mod), `s${mod.id}`);
const lockTag = (mod, cls) =>
  mod.locked
    ? `<button class="${cls}" data-a="lock" ${forMod(mod)} data-f="k${esc(mod.id)}" data-tip="Locked. Turn all on and Turn all off skip this mod. Click to unlock." aria-label="Unlock ${esc(mod.title)}">${PADLOCK}</button>`
    : "";
const moreButton = (mod) =>
  `<button class="more" aria-haspopup="menu" aria-expanded="false" aria-label="More for ${esc(mod.title)}" data-a="menu" ${forMod(mod)} data-f="m${esc(mod.id)}">${DOTS}</button>`;
const priorityInput = (mod) =>
  `<label class="pri"><input type="number" step="1" value="${Number(mod.priority) || 0}" data-pri="${esc(mod.id)}" data-f="p${esc(mod.id)}" aria-label="Priority for ${esc(mod.title)}"></label>`;
const artButton = (mod) =>
  `<button class="art" data-a="open" ${forMod(mod)} data-f="a${esc(mod.id)}" aria-label="${esc(mod.title)}, details">${cover(mod)}</button>`;
const contentKinds = (mod) =>
  Object.keys(CONTENT_LABELS).filter((k) => mod.checklist?.[k]).map((k) => CONTENT_LABELS[k]).join(", ") || "No content";

const empty = (text, buttons) =>
  `<div class="empty"><img src="./assets/art/box.webp" alt=""><p>${text}</p><div class="acts">${buttons}</div></div>`;

function modCard(mod) {
  return `<div class="mod" data-mod="${esc(mod.id)}">${artButton(mod)}${lockTag(mod, "seal")}${moreButton(mod)}<div class="cap"><b>${esc(mod.title)}</b>${useSwitch(mod)}</div></div>`;
}

function modLine(S, mod) {
  const overlaps = mod.enabled ? overlapGroups(S, mod.id).length : 0;
  const about = [version(mod.version), esc(description(mod))].filter(Boolean).join(". ");
  return `<div class="line" data-mod="${esc(mod.id)}">${artButton(mod)}<div><b>${esc(mod.title)}</b><small>${about}</small></div><small class="what">${contentKinds(mod)}</small><span class="ovl">${overlaps ? `<button class="link" data-a="overlaps" ${forMod(mod)} data-f="o${esc(mod.id)}">${plural(overlaps, "overlap")}</button>` : ""}</span>${priorityInput(mod)}<span>${lockTag(mod, "lock")}</span>${useSwitch(mod)}${moreButton(mod)}</div>`;
}

function library(S) {
  if (!S.loaded) return "";
  if (!S.modsFolder) {
    return empty(S.gameLocation ? "Your mods folder couldn't be found." : "Choose your game to get started.", button("Open Setup", "setup"));
  }
  if (!S.mods.length) return empty("No mods yet.", button("Browse GameBanana", "page", { data: 'data-v="browse"', cls: "main" }) + button("Add a file", "add"));
  const mods = visibleMods(S);
  if (!mods.length) return empty("No mods match.", button("Show all mods", "clear"));
  if (S.view !== "list") return mods.map(modCard).join("");
  return `<div class="table"><div class="line head" aria-hidden="true"><span></span><span>Mod</span><span class="what">Contents</span><span class="ovl">Overlaps</span><span class="pri" data-tip="When mods overlap, the higher number wins">Priority</span><span></span><span>On</span><span></span></div>${mods.map((m) => modLine(S, m)).join("")}</div>`;
}

const select = (id, label, value, options) =>
  `<select id="${id}" data-f="${id}" aria-label="${label}">${options.map(([k, text]) => `<option value="${k}" ${value === k ? "selected" : ""}>${text}</option>`).join("")}</select>`;

function pages(S) {
  return [["mine", "My mods"], ["browse", "Browse"]]
    .map(([k, label]) => `<button class="tab" data-a="page" data-v="${k}" data-f="pg${k}" ${S.page === k ? 'aria-current="page"' : ""}>${label}</button>`)
    .join("");
}

function bar(S) {
  if (S.page === "browse") {
    const { mods, loading } = S.browse;
    return `<span class="from">${mods ? `${plural(mods.length, "mod")} on GameBanana` : ""}</span><span class="gap"></span>${select("browseSort", "Sort GameBanana mods", S.browseSort, [["new", "Newest"], ["downloads", "Most downloaded"], ["likes", "Most liked"]])}<button class="tab" data-a="browseRefresh" data-f="browseRefresh" ${loading ? "disabled" : ""}>${loading ? "Loading" : "Refresh"}</button>`;
  }
  const on = S.mods.filter((m) => m.enabled).length;
  const tab = (k, label, n) =>
    `<button class="tab" data-a="filter" data-v="${k}" data-f="f${k}" aria-pressed="${S.filter === k}">${label} ${n}</button>`;
  return `${tab("all", "All", S.mods.length)}${tab("on", "On", on)}${tab("off", "Off", S.mods.length - on)}<span class="gap"></span>${select("sort", "Sort mods", S.sort, [["priority", "By priority"], ["name", "By name"], ["on", "On first"]])}<button class="tab" data-a="view" data-f="view">${S.view === "list" ? "Covers" : "List"}</button><button class="tab" data-a="libraryMenu" data-f="lib" aria-haspopup="menu" aria-label="More library actions">${DOTS}</button>`;
}

/* ── GameBanana ──────────────────────────────────────────── */

const shortNumber = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n < 10000 ? 1 : 0).replace(".0", "")}k` : String(n));
function fileSize(bytes) {
  if (bytes < 1048576) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / 1048576;
  return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`;
}
const dateOf = (ms) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const usableFiles = (g) => g.files.filter((f) => f.installable && !f.flagged);
const libraryCopy = (S, g) => S.mods.find((m) => m.gamebanana?.modId === g.id);

function browseMods(S) {
  const key = { downloads: "downloads", likes: "likes" }[S.browseSort] || "addedAt";
  return (S.browse.mods || [])
    .filter((g) => !S.query || `${g.title} ${g.author} ${g.description} ${g.category}`.toLowerCase().includes(S.query))
    .sort((a, b) => b[key] - a[key]);
}

function browseCover(g) {
  const image = g.image ? `<img class="scene" src="${esc(g.image)}" alt="" draggable="false" loading="lazy">` : "";
  return `<span class="cover ${g.warning ? "spoil" : ""}" data-letter="${firstLetter(g.title)}">${image}${g.warning ? `<em>${esc(g.warning)}</em>` : ""}</span>`;
}

function downloadProgress({ stage, value = 0 }) {
  const label = { download: `${Math.floor(value * 100)}%`, unpack: "Unpacking" }[stage] || "Starting";
  return { label, filled: stage === "unpack" ? 1 : value };
}

/** What can be done with a GameBanana mod right now. `big`: in its dialog. */
function getButton(S, g, big = false) {
  const cls = big ? "btn main" : "get";
  const attrs = `data-id="${g.id}" data-f="get${g.id}${big ? "d" : ""}"`;
  const progress = S.downloads[g.id];
  if (progress) {
    const { label, filled } = downloadProgress(progress);
    return `<button class="${cls} busy" data-a="cancelGet" ${attrs} data-tip="Click to cancel" aria-label="Cancel getting ${esc(g.title)}"><i style="transform:scaleX(${filled})"></i><span>${label}</span></button>`;
  }
  const files = usableFiles(g);
  const mine = libraryCopy(S, g);
  if (!files.length) {
    if (mine) return '<span class="had">Added</span>';
    return big ? "" : `<button class="get" data-a="browseOpen" ${attrs} aria-label="View ${esc(g.title)}">View</button>`;
  }
  let label = big ? "Get this mod" : "Get";
  if (mine) {
    const current = files.some((f) => f.id === mine.gamebanana.fileId);
    const picked = big && S.dlg?.file ? S.dlg.file : mine.gamebanana.fileId;
    if (current && picked === mine.gamebanana.fileId) return '<span class="had">Added</span>';
    label = current ? "Switch to this file" : "Update";
  }
  return `<button class="${cls}" data-a="get" ${attrs} aria-label="${label}: ${esc(g.title)}">${label}</button>`;
}

function browse(S) {
  const { mods, error } = S.browse;
  if (error && !mods) return empty(esc(error), button("Try again", "browseRefresh"));
  if (!mods) return '<div class="empty" role="status"><p>Loading mods from GameBanana</p></div>';
  const list = browseMods(S);
  if (!list.length) return empty("Nothing on GameBanana matches.", button("Show all mods", "clear"));
  // The buttons are filled in separately, so progress doesn't redraw covers.
  return list
    .map((g) => `<div class="mod"><button class="art" data-a="browseOpen" data-id="${g.id}" data-f="b${g.id}" aria-label="${esc(g.title)}, details">${browseCover(g)}</button><div class="cap"><div><b>${esc(g.title)}</b><small>${esc(g.author)}, ${shortNumber(g.downloads)} downloads</small></div><span data-get="${g.id}"></span></div></div>`)
    .join("");
}

/* ── Dock ────────────────────────────────────────────────── */

const say = (title, body, alert = false) => `<div class="say" ${alert ? 'role="alert"' : ""}><b>${title}</b>${body}</div>`;
const link = (label, action, data = "", tip = "") =>
  `<button class="link" data-a="${action}" data-f="dock${action}" ${data} ${tip ? `data-tip="${esc(tip)}"` : ""}>${label}</button>`;
const play = (label, action, data = "") =>
  `<button class="play" data-a="${action}" data-f="play" ${data}><span>${label}</span></button>`;

const isMissing = (r) => r.installed === false || r.installed === "outdated";
const missingRequirement = (S) => S.requirements.find(isMissing);
/** Not when nothing is installed; "never" can still mean an old version's mods. */
const canRemove = (S) => Boolean(S.modsFolder && S.status) && S.status.state !== "no-game" && S.status.installedCount !== 0;

function installNote(S) {
  const status = S.status;
  if (!status) return "Checking";
  if (status.state === "unknown") return "Install needed";
  return status.changes.length ? `${plural(status.changes.length, "change")} to install` : "Up to date";
}

function dock(S) {
  if (!S.loaded) return say("Loading your mods", "");
  const run = S.run;
  if (run?.failed) {
    const safe = run.progress < 95 ? "<span>Your game wasn't changed.</span> " : "<span>The game folder may be half updated.</span> ";
    const log = link("Log", "log") + (S.gameLocation ? link("Play anyway", "playRaw", "", "Starts the game without installing your changes") : "");
    if (run.checking) return say("Install failed", `<span>Finding out which mod caused it.</span> ${log}`, true) + play("Wait", "none", 'aria-disabled="true"');
    if (run.bad) {
      const mod = modOrName(S, run.bad);
      return say(`${esc(mod.title)} has a problem`, safe + link("See why", "test", forMod(mod)) + log, true) + play(`${run.play ? "Play" : "Install"} without it`, "skipBad");
    }
    return say("Install failed", safe + link("See why", "failure") + log, true) + play("Try again", "retry");
  }
  if (run) {
    const percent = Math.round(run.progress);
    const title = run.removing ? "Removing mods" : `Installing ${plural(run.count, "mod")}`;
    return say(title, `<span>${esc(run.step)}</span> ${link("Log", "log")}`) + `<button class="play" aria-disabled="true" data-f="play"><i style="transform:scaleX(${1 - percent / 100})"></i><span>${percent}%</span></button>`;
  }
  if (!S.gameLocation) return say("Where is your game?", "<span>Pick Jujutsu Kaisen CC.exe</span>") + play("Choose", "path", 'data-k="exe"');
  if (!S.modsFolder) return say("No mods folder", "<span>Pick one in Setup.</span>", true) + play("Setup", "setup");
  const on = S.mods.filter((m) => m.enabled).length;
  const missing = missingRequirement(S);
  const overlaps = overlapGroups(S).length;
  const links =
    link(installNote(S), "changes", "", "See what differs from the mods in your game") +
    (overlaps ? link(plural(overlaps, "overlap"), "overlaps", "", "Mods that set the same thing to different values") : "");
  if (missing) {
    const state = `${esc(missing.name)} is ${missing.installed === "outdated" ? "out of date" : "missing"}`;
    if (on) return say(`Mods won't load yet: ${state}`, link("Play anyway", "play") + links, true) + play("Fix it", "requirement", `data-id="${esc(missing.id)}"`);
    return say("No mods on", links + link(state, "setup", "", "Mods won't load without it")) + play("Play", "play");
  }
  return say(on ? `${plural(on, "mod")} on` : "No mods on", links) + play("Play", "play");
}

/* ── Dialogs ─────────────────────────────────────────────── */

const heading = (text) => `<h2 id="dt">${text}</h2>`;
const TRUST = "<p>Only get mods from people you trust. They can include scripts that run on your computer.</p>";
const gone = (what) => `${heading(`${what} any more`)}<div class="acts">${DONE}</div>`;

const DIALOGS = {
  message(S, d) {
    return `${heading(esc(d.title))}<p class="long">${esc(d.text)}</p><div class="acts">${DONE}</div>`;
  },

  mod(S, d) {
    const mod = modById(S, d.id);
    if (!mod) return gone("That mod isn't in your library");
    const lines = [`Contents: ${contentKinds(mod)}`, `Version: ${version(mod.version) || "not set"}`, `<code>${esc(mod.fullPath)}</code>`];
    const overlaps = overlapGroups(S, mod.id).map((g) =>
      row(
        g.winner === mod.id ? "Wins an overlap" : "Loses an overlap",
        `With ${joinNames(g.ids.filter((id) => id !== mod.id).map((id) => esc(modOrName(S, id).title)))}, over ${overlapSummary(g.items)}`,
        button("Change", "duel", { data: `data-k="${esc(g.key)}"`, focus: g.key }),
      ),
    );
    const data = forMod(mod);
    const about = description(mod);
    const short = about.length > MAX_SHORT_DESCRIPTION ? `${about.slice(0, MAX_SHORT_DESCRIPTION).trimEnd()}…` : about;
    return `<div class="top"><div class="art">${cover(mod)}</div><div>${heading(esc(mod.title))}<p>${esc(short) || "No description."}</p></div></div>
      <div class="rows">
      ${row("Use this mod", "", useSwitch(mod, "Use this mod"))}
      ${row("Lock", "Turn all on and Turn all off will skip this mod", toggle("lock", mod.locked, "Lock", data, "lk"))}
      ${row("Priority", "When mods overlap, the higher number wins", priorityInput(mod))}
      ${overlaps.join("")}
      ${short !== about ? details(S, "about", "Full description", `<p class="long">${esc(about)}</p>`) : ""}
      ${details(S, "inside", "What's inside", `<p>${lines.join("<br>")}</p>`)}
      ${details(S, "authors", "For mod authors", `<div class="acts">${button("Test patch", "test", { data, tip: TIPS.test })}${button("Export .jjkmod", "export", { data, tip: TIPS.export })}${button("Create manifest", "manifest", { data, tip: TIPS.manifest })}${button("Open folder", "folder", { data, tip: TIPS.folder })}${button("Copy path", "copyPath", { data, tip: TIPS.copyPath })}</div>`)}
      </div><div class="acts">${mod.gamebanana ? button("GameBanana page", "url", { data: `data-url="https://gamebanana.com/mods/${Number(mod.gamebanana.modId)}"` }) : ""}${DONE}</div>`;
  },

  overlaps(S, d) {
    const all = overlapGroups(S, d.id);
    const types = [...new Set(all.flatMap((g) => g.items.map((c) => c.type)))];
    const type = types.includes(d.type) ? d.type : "";
    const list = type ? all.filter((g) => g.items.some((c) => c.type === type)) : all;
    const chip = (k, label) => `<button class="tab" data-a="overlapType" data-v="${k}" data-f="t${k}" aria-pressed="${type === k}">${label}</button>`;
    const clean = S.conflicts?.cleanSharedRows || 0;
    const warnings = S.conflicts?.warnings || [];
    return `${heading(d.id ? `Overlaps with ${esc(modOrName(S, d.id).title)}` : "Overlaps")}
      <p>These mods set the same thing to different values. The higher priority wins. Click one to change it.</p>
      ${types.length > 1 ? `<div class="chips">${chip("", "All")}${types.map((t) => chip(t, OVERLAP_TYPES[t]?.[0] || esc(t))).join("")}</div>` : ""}
      <div class="rows">${
        list
          .map((g) => {
            const items = type ? g.items.filter((c) => c.type === type) : g.items;
            const losers = joinNames(g.ids.slice(1).map((id) => esc(modOrName(S, id).title)));
            return `<button class="row" data-a="duel" data-k="${esc(g.key)}" data-f="g${esc(g.key)}"><span class="pair">${g.ids.slice(0, 3).map((id) => `<span class="art">${cover(modOrName(S, id))}</span>`).join("")}</span><div><b>${esc(modOrName(S, g.winner).title)} wins</b><p>Over ${losers}, for ${overlapSummary(items)}${g.tie ? ". Same priority, decided by folder name" : ""}</p></div></button>`;
          })
          .join("") || "<p>No overlaps.</p>"
      }</div>
      ${clean ? `<p>${plural(clean, "more row")} ${clean === 1 ? "is" : "are"} edited by several mods and ${clean === 1 ? "merges" : "merge"} cleanly.</p>` : ""}
      ${warnings.length ? `<p>Some files couldn't be checked:</p>${warnings.map((w) => `<p><code>${esc(w)}</code></p>`).join("")}` : ""}
      <div class="acts">${d.id ? button("Show all", "overlaps") : ""}${DONE}</div>`;
  },

  duel(S, d) {
    const all = overlapGroups(S);
    const index = all.findIndex((g) => g.key === d.key);
    const group = all[index];
    if (!group) return `${heading("No overlap here any more")}<div class="acts">${button("All overlaps", "overlaps")}${DONE}</div>`;
    const ids = [...group.ids].sort(); // stays put when the winner changes
    const next = all[index + 1];
    const sides = ids.map((id) => {
      const mod = modOrName(S, id);
      const wins = group.winner === id;
      return `<button class="side" role="radio" aria-checked="${wins}" data-a="pick" ${forMod(mod)} data-f="d${esc(id)}"><span class="art">${cover(mod)}</span><b>${esc(mod.title)}</b><small>${wins ? "Wins" : "Loses"}, priority ${Number(mod.priority) || 0}</small></button>`;
    });
    const values = () =>
      group.items
        .slice(0, MAX_EXACT_VALUES)
        .map((c) => {
          const set = [...c.mods].reverse().filter((m) => typeof m.value === "string");
          return `<p><code>${esc(c.key)}</code><br>${set.map((m) => `${esc(m.title || m.id)}: <code>${esc(m.value)}</code>`).join("<br>") || "Each mod has its own copy of this file."}</p>`;
        })
        .join("") + (group.items.length > MAX_EXACT_VALUES ? `<p>And ${group.items.length - MAX_EXACT_VALUES} more.</p>` : "");
    return `${heading("Which one should win?")}<p>${ids.length === 2 ? "Both" : `All ${ids.length}`} mods change ${overlapSummary(group.items)}. Everything else in them still works together.</p>
      <div class="duel" style="--sides:${Math.min(ids.length, 4)}" role="radiogroup" aria-labelledby="dt">${ids.length === 2 ? CLASH : ""}${sides.join("")}</div>
      ${group.tie ? "<p>They have the same priority, so the folder name that sorts last wins. Click a cover to decide it yourself.</p>" : ""}
      <div class="rows">${details(S, "values", "Exact values", S.dlg.open?.values ? values() : "")}</div>
      <div class="acts">${button("All overlaps", "overlaps")}${next ? button("Next", "duel", { data: `data-k="${esc(next.key)}"`, cls: "main end" }) : DONE}</div>`;
  },

  changes(S) {
    const status = S.status || { state: "unknown", changes: [] };
    const pending = status.changes.length || status.state === "unknown";
    const title = status.changes.length ? `${plural(status.changes.length, "change")} to install` : pending ? "Install needed" : "Up to date";
    const last = status.installedAt ? `Last installed ${esc(new Date(status.installedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }))}.` : "Nothing has been installed yet.";
    return `${heading(title)}<p>${last}${status.state === "unknown" ? " An older version installed your mods, so what's in the game isn't known." : ""}${pending ? " Play installs these first." : ""}</p>
      <div class="rows">${status.changes.map((c) => `<div class="row"><span class="pair"><span class="art">${cover(modOrName(S, c.id))}</span></span><div><b>${esc(modOrName(S, c.id).title)}</b><p>${CHANGE_LABELS[c.kind] || esc(c.kind)}</p></div></div>`).join("")}</div>
      <div class="acts">${button(pending ? "Install only" : "Install again", "install", { cls: pending ? "main" : "", tip: "Updates the game without starting it" })}${pending ? button("Play without installing", "playRaw", { tip: "Starts the game with the mods from your last install" }) : ""}${button("Install log", "log", { tip: "Every step of the last install" })}${DONE}</div>`;
  },

  log(S) {
    const lines = S.log.slice(-MAX_LOG_LINES);
    return `${heading("Install log")}<div class="log" tabindex="0" id="logbox">${lines.map((l) => `<div class="${l.error ? "e" : ""}">${esc(l.text)}</div>`).join("") || "Nothing has been installed since the app opened."}</div>
      <div class="acts">${button(S.verbose ? "Detailed log is on" : "Turn on detailed log", "verbose", { tip: "Shows raw tool output in the next install" })}${button("Copy", "copyLog")}${DONE}</div>`;
  },

  test(S, d) {
    const mod = modOrName(S, d.id);
    const r = d.result;
    if (!r) return `${heading("Testing")}<p role="status">Patching ${esc(mod.title)} the way an install does. Nothing is written to the game.</p><div class="acts">${DONE}</div>`;
    const byFile = new Map();
    for (const [list, bad] of [[r.errors, true], [r.warnings || [], false]]) {
      for (const item of list) {
        if (!byFile.has(item.file)) byFile.set(item.file, []);
        byFile.get(item.file).push({ bad, text: item.message });
      }
    }
    const passed = r.checked.filter((f) => !byFile.has(f));
    const title = r.errors.length
      ? "This mod would fail"
      : r.warnings?.length
        ? `Patches, with ${plural(r.warnings.length, "warning")}`
        : r.checked.length ? "Patches cleanly" : "No JSON files to check";
    return `${heading(title)}<p>${esc(mod.title)} was ${r.dryRun?.ran ? "tested the way an install does it" : "checked"}. Nothing was written to the game.</p>${r.dryRun?.note ? `<p>${esc(r.dryRun.note)}</p>` : ""}
      <div class="rows">${[...byFile].map(([file, items]) => `<div class="result"><b class="${items.some((i) => i.bad) ? "bad" : ""}">${esc(file)}</b>${items.map((i) => `<code>${esc(i.text)}</code>`).join("")}</div>`).join("")}
      ${passed.length ? details(S, "passed", `${plural(passed.length, "file")} passed`, passed.map((f) => `<code>${esc(f)}</code>`).join("<br>")) : ""}</div>
      <div class="acts">${button("Test again", "test", { data: forMod(mod), tip: "Run this after fixing the file" })}${button("Open folder", "folder", { data: forMod(mod), tip: TIPS.folder })}${DONE}</div>`;
  },

  add(S, d) {
    const i = d.info;
    const title = esc(i.displayName || i.title || i.modFolderName);
    const next = version(i.version) || "with no version";
    const now = version(i.existingVersion) || "a copy with no version";
    const [question, text, ok] = {
      update: [`Update ${title}?`, `${next} will replace ${now}.`, "Update"],
      same: [`Reinstall ${title}?`, `You already have ${now}. Its files will be replaced.`, "Reinstall"],
      older: ["You have a newer version", `This file is ${title} ${next}. You have ${now}, so nothing will change.`, ""],
    }[i.status] || [`Add ${title}?`, `${i.version ? `${next}. ` : ""}You don't have this mod yet.`, "Add mod"];
    const mod = modById(S, i.modFolderName) || { id: i.modFolderName, title: i.title || i.modFolderName };
    return `<div class="top"><div class="art">${cover(mod)}</div><div>${heading(question)}<p>${text}</p></div></div>${ok ? TRUST : ""}<div class="acts">${ok ? `<button class="btn end" data-a="close" data-f="close">Cancel</button>${button(ok, "addConfirm", { cls: "main" })}` : DONE}</div>`;
  },

  remove(S, d) {
    return `${heading("Remove mods from the game?")}<p>${d.play ? "All your mods are off, so playing now removes the ones in your game. " : ""}Everything the manager installed will be taken out of the game folder. Your library stays as it is, and files you placed there yourself are left alone.</p><div class="acts"><button class="btn end" data-a="close" data-f="close">Keep them</button>${button(d.play ? "Remove and play" : "Remove", "removeConfirm", { cls: "main" })}</div>`;
  },

  legacy(S, d) {
    const items = S.legacy.filter((i) => d.ids.includes(i.id));
    return `${heading(`Delete ${joinNames(items.map((i) => esc(i.name)))}?`)}<p>This can't be undone. If you put your own Lua mods in these folders, they are deleted too.</p><p>${items.flatMap((i) => i.paths.filter((p) => p.exists).map((p) => `<code>${esc(p.rel)}</code>`)).join("<br>")}</p><div class="acts"><button class="btn end" data-a="close" data-f="close">Keep them</button>${button("Delete", "legacyConfirm", { cls: "main" })}</div>`;
  },

  browseItem(S, d) {
    const g = S.browse.mods?.find((m) => m.id === d.id);
    if (!g) return gone("That mod isn't on GameBanana");
    const usable = usableFiles(g);
    const mine = libraryCopy(S, g)?.gamebanana.fileId;
    const picked = d.file || (usable.some((f) => f.id === mine) ? mine : usable[0]?.id);
    const files = usable
      .map((f) => `<label class="row">${usable.length > 1 ? `<input type="radio" name="file" value="${f.id}" data-f="file${f.id}" ${picked === f.id ? "checked" : ""}>` : ""}<div><b>${esc(f.name)}</b>${f.note ? `<p>${esc(f.note)}</p>` : ""}</div><span>${fileSize(f.size)}</span></label>`)
      .join("");
    return `<div class="art hero" ${g.warning ? `tabindex="0" aria-label="Show the cover. ${esc(g.warning)}"` : ""}>${browseCover(g)}</div>${heading(esc(g.title))}<p>By ${esc(g.author)}. ${g.version ? `${version(g.version)}. ` : ""}Added ${dateOf(g.addedAt * 1000)}. ${g.downloads.toLocaleString()} downloads, ${plural(g.likes, "like")}.</p>
      <p class="long about">${esc(g.description)}</p>
      ${usable.length ? `${usable.length > 1 ? "<p><b>Pick which version you want</b></p>" : ""}<div class="rows">${files}</div>${TRUST}` : `<p class="warn">${g.unchecked ? "GameBanana didn't say what's in this upload. Refresh the list to try again." : "The manager can't install this upload. You can still open its page."}</p>`}
      <div class="acts">${button("Open on GameBanana", "url", { data: `data-url="${esc(g.url)}"` })}<button class="btn end" data-a="close" data-f="close">Close</button><span data-get="${g.id}" data-big></span></div>`;
  },

  setup(S) {
    const path = (k, label, value, custom) =>
      row(label, value ? `<code>${esc(value)}</code>` : "Not set", (custom ? button("Reset", "clearPath", { data: `data-k="${k}"`, focus: k }) : "") + button(value ? "Change" : "Choose", "path", { data: `data-k="${k}"`, focus: k }));
    const requirements = S.requirements.map((r) => {
      const missing = isMissing(r);
      const why = esc([r.description, r.statusDetail].filter(Boolean).join(" "));
      const state = r.installed === true ? "Installed" : missing ? `${r.installed === "outdated" ? "Out of date" : "Missing"}. ${why}` : "Can't be checked";
      return row(esc(r.name), state, requirementButton(r));
    });
    const old = S.legacy.filter((i) => i.found);
    const update = S.update;
    const updateText = !update ? "Checking for updates" : !update.ok ? "Couldn't check for updates" : update.hasRelease && !update.upToDate ? `${version(update.latestVersion)} is available` : "Up to date";
    const inGame = S.status?.installedCount;
    return `${heading("Setup")}
      <h3>Needed to play</h3><div class="group">${path("exe", "Game", S.gameLocation)}${requirements.join("")}
      ${old.length ? row("Old setup files", `${joinNames(old.map((i) => esc(i.name)))} found. Not needed unless you write Lua mods.`, button("Review", "wizard", { data: 'data-n="2"', focus: "2", tip: "Choose which old files to delete" })) : ""}</div>
      <h3>Folders</h3><div class="group">${path("mods", "Mods", S.modsFolder, S.modsFolderOverride)}${path("unpacked", "Unpacked assets", S.unpackedAssetsPath, S.unpackedAssetsPath)}</div>
      <h3>App</h3><div class="group">${row(`Version ${esc(update?.currentVersion || "")}`, updateText, update?.latestUrl ? button(update.hasRelease && !update.upToDate ? "Update" : "Releases", "url", { data: `data-url="${esc(update.latestUrl)}"`, cls: update.hasRelease && !update.upToDate ? "main" : "" }) : "")}
      ${row("Theme", "", button({ auto: "Match Windows", light: "Light", dark: "Dark" }[S.theme], "theme"))}
      ${row("Detailed install log", "Shows raw tool output", toggle("verbose", S.verbose, "Detailed install log", "", "verb"))}
      ${row("First-time setup", "Go through the three steps again", button("Start", "wizard", { data: 'data-n="1"', focus: "1" }))}
      ${canRemove(S) ? row("Mods in the game", inGame ? `${plural(inGame, "mod")} installed` : "Take out everything the manager installed", button("Remove all", "remove", { cls: "risk", tip: TIPS.remove })) : ""}</div>
      <div class="acts">${DONE}</div>`;
  },

  wizard(S, d) {
    const old = S.legacy.filter((i) => i.found);
    const missing = missingRequirement(S);
    const chooseFirst = `${heading("Choose your game first")}<p>Go back to step 1 and pick the game.</p>`;
    const body = [
      () => `${heading(S.gameLocation ? "Is this your game?" : "Where is your game?")}<p>${S.gameLocation ? `<code>${esc(S.gameLocation)}</code>` : "Pick Jujutsu Kaisen CC.exe in the game's Binaries\\Win64 folder."}</p><div class="acts">${button(S.gameLocation ? "Choose another" : "Choose game", "path", { data: 'data-k="exe"', cls: S.gameLocation ? "" : "main" })}</div>`,
      () => !S.gameLocation ? chooseFirst : `${heading(old.length ? "Delete old setup files?" : "No old files left")}<p>${old.length ? "Older guides used these. You only need them if you write UE4SS Lua mods." : "There is nothing to clean up."}</p><div class="rows">${old.map((i) => `<label class="row"><input type="checkbox" name="legacy" value="${esc(i.id)}" checked><div><b>${esc(i.name)}</b><p>${i.paths.filter((p) => p.exists).map((p) => `<code>${esc(p.rel)}</code>`).join("<br>")}</p></div></label>`).join("")}</div>${old.length ? `<div class="acts">${button("Delete ticked files", "legacy")}</div>` : ""}`,
      () => !S.gameLocation ? chooseFirst : !S.requirements.length
        ? `${heading("Checking")}<p role="status">Looking for what the game needs to load mods.</p>`
        : `${heading(missing ? `Install ${esc(missing.name)}` : "You're ready to play")}<p>${missing ? esc(missing.description) : "The game will load your mods."}</p>${missing ? `<div class="acts">${requirementButton(missing)}</div>` : ""}`,
    ][d.n - 1]();
    return `<p class="step">Step ${d.n} of 3</p>${body}<div class="acts last">${d.n > 1 ? button("Back", "wizard", { data: `data-n="${d.n - 1}"`, focus: "back" }) : button("Skip", "close")}${d.n < 3 ? button("Next", "wizard", { data: `data-n="${d.n + 1}"`, cls: "main end", focus: "next" }) : '<button class="btn main end" data-a="close" data-f="close">Finish</button>'}</div>`;
  },
};

function requirementButton(r) {
  const bundled = r.zipPath || r.exePath;
  const missing = isMissing(r);
  if (!bundled) return r.url ? button("Download", "url", { data: `data-url="${esc(r.url)}"`, cls: missing ? "main" : "" }) : "";
  const label = r.installed === true ? "Reinstall" : r.installed === "outdated" ? "Update" : "Install";
  return button(label, "requirement", { data: `data-id="${esc(r.id)}"`, cls: missing ? "main" : "", focus: r.id });
}

const WIDE_DIALOGS = new Set(["mod", "changes", "duel", "log", "setup", "overlaps", "browseItem"]);
const dialog = (S) => DIALOGS[S.dlg.kind](S, S.dlg);

/* ── Menus ───────────────────────────────────────────────── */

const TIPS = {
  test: "Checks this mod's JSON files for errors without changing the game",
  export: "Packs this mod into one file you can share",
  manifest: "Adds the file that holds a mod's name, version and priority",
  folder: "Shows this mod's files in Explorer",
  copyPath: "Copies this mod's folder location",
  remove: "Clears installed mods from the game. Your library stays.",
};

/** Menu entries: [label, action, data, tip, class], or null for a divider. */
function modMenu(S, mod) {
  const data = forMod(mod);
  const overlaps = mod.enabled ? overlapGroups(S, mod.id).length : 0;
  return [
    ["Details", "open", data],
    [mod.enabled ? "Turn off" : "Turn on", "toggle", data],
    mod.locked
      ? ["Unlock", "lock", data, "Lets Turn all on and Turn all off change this mod again"]
      : ["Lock", "lock", data, "Turn all on and Turn all off will skip this mod"],
    ...(overlaps ? [[`Show ${plural(overlaps, "overlap")}`, "overlaps", data, "See what this mod and others set differently"]] : []),
    null,
    ["Open folder", "folder", data, TIPS.folder],
    ["Copy path", "copyPath", data, TIPS.copyPath],
    null,
    ["Test patch", "test", data, TIPS.test],
    ["Export .jjkmod", "export", data, TIPS.export],
    ["Create manifest", "manifest", data, TIPS.manifest],
  ];
}
function libraryMenu(S) {
  return [
    ["Turn all on", "allOn", "", "Skips locked mods"],
    ["Turn all off", "allOff", "", "Skips locked mods"],
    null,
    ["Refresh library", "refresh", "", "Looks for mods added or changed in the mods folder"],
    ["Open mods folder", "modsFolder", "", "Shows where all your mods are kept"],
    ...(canRemove(S) ? [null, ["Remove mods from the game", "remove", "", TIPS.remove, "risk"]] : []),
  ];
}
const menu = (items) =>
  items
    .map((i) => (i ? `<button role="menuitem" data-a="${i[1]}" ${i[2] || ""} ${i[3] ? `data-tip="${esc(i[3])}"` : ""} class="${i[4] || ""}">${i[0]}</button>` : "<hr>"))
    .join("");

/** Full-screen "Domain Expansion" shown while the game starts. */
function domain() {
  const rays = Array.from({ length: 48 }, (_, i) => {
    const angle = (i * Math.PI) / 24;
    const width = 0.018 + (i % 3) * 0.014;
    const near = 250 + (i % 4) * 36;
    const at = (radius, a) => `${(radius * Math.cos(a)).toFixed(1)} ${(radius * Math.sin(a)).toFixed(1)}`;
    return `<path fill="${i % 2 ? "#3a0d1c" : "#241743"}" d="M${at(near, angle)}L${at(900, angle - width)} ${at(900, angle + width)}z"/>`;
  }).join("");
  return `<svg viewBox="-500 -300 1000 600" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${rays}</svg><img src="./assets/art/shrine.webp" alt=""><p><b lang="ja" aria-hidden="true">領域展開</b><span>Starting the game</span></p>`;
}

const RendererViews = {
  esc, plural, modById, modOrName, overlapGroups, overlapSummary, visibleMods, usableFiles, libraryCopy, missingRequirement, fileSize,
  library, browse, getButton, downloadProgress, canRemove, pages, bar, dock, dialog, WIDE_DIALOGS, modMenu, libraryMenu, menu, domain,
};
if (inNode) module.exports = RendererViews;
else globalThis.RendererViews = RendererViews;
})();
