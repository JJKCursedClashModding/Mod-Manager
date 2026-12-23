const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../renderer/views");

const mod = (id, extra = {}) => ({ id, title: id, version: "1.0", priority: 0, enabled: true, fullPath: `C:\\Mods\\${id}`, checklist: {}, ...extra });
const field = (row, ids, tie = false) => ({
  type: "datatable", table: "T", row, key: `T :: ${row}`, tie, winnerId: ids.at(-1),
  mods: ids.map((id) => ({ id, title: id, value: "1" })), // loser → winner, as lib/conflicts.js returns them
});
const state = (extra = {}) => ({
  loaded: true, gameLocation: "C:\\g.exe", modsFolder: "C:\\Mods", mods: [mod("A"), mod("B")], conflicts: { conflicts: [] },
  status: { state: "up-to-date", changes: [], installedAt: null }, requirements: [], legacy: [], update: null, downloads: {}, log: [],
  browse: { mods: null }, page: "mine", query: "", filter: "all", sort: "priority", view: "covers", theme: "dark", dlg: null, run: null, ...extra,
});
const gb = (extra = {}) => ({
  id: 7, title: "G", author: "x", description: "", version: "", downloads: 1, likes: 0, addedAt: 1, category: "", image: null, warning: null, url: "",
  files: [{ id: 1, name: "a.rar", note: "", size: 10, installable: true, flagged: false }], ...extra,
});

test("overlaps are grouped by the mods involved, winner first", () => {
  const S = state({ conflicts: { conflicts: [field("r1", ["A", "B"]), field("r2", ["A", "B"]), field("r3", ["C", "B"], true)] } });
  const groups = V.overlapGroups(S);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].ids, ["B", "A"]);
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[1].tie, true);
  assert.equal(V.overlapGroups(S, "A").length, 1);
  assert.equal(V.overlapSummary(groups[0].items), "2 table values in T");
});

test("mod text can't inject HTML", () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const S = state({ mods: [mod("A", { title: evil, description: evil, version: evil })] });
  for (const view of ["covers", "list"]) assert.ok(!V.library({ ...S, view }).includes("<img src=x"));
  assert.ok(!V.dialog({ ...S, dlg: { kind: "mod", id: "A" } }).includes("<img src=x"));
  assert.ok(!V.browse({ ...S, browse: { mods: [gb({ title: evil, author: evil, warning: evil })] } }).includes("<img src=x"));
});

test("GameBanana button: get, added, update, progress, view", () => {
  const mine = (fileId) => state({ mods: [mod("G", { gamebanana: { modId: 7, fileId } })] });
  assert.match(V.getButton(state(), gb()), />Get</);
  assert.match(V.getButton(mine(1), gb()), />Added</);
  assert.match(V.getButton(mine(99), gb()), />Update</);
  assert.match(V.getButton(state({ downloads: { 7: { stage: "download", value: 0.5 } } }), gb()), />50%</);
  assert.match(V.getButton(state(), gb({ files: [] })), />View</);
});

test("dock says what Play will do", () => {
  assert.match(V.dock(state()), /Up to date/);
  assert.match(V.dock(state({ status: { state: "stale", changes: [{ id: "A", kind: "added" }] } })), /1 change to install/);
  assert.match(V.dock(state({ requirements: [{ id: "x", name: "Bypass", installed: false }] })), /Fix it/);
  assert.match(V.dock(state({ run: { failed: true, progress: 40, bad: "A" } })), /A has a problem.*game wasn't changed/s);
  assert.doesNotMatch(V.dock(state({ run: { failed: true, progress: 96 } })), /wasn't changed/);
  assert.match(V.dock(state({ run: { failed: true, progress: 40 } })), /Play anyway/);
});

test("every dialog renders", () => {
  const conflicts = { conflicts: [field("r1", ["A", "B"])], cleanSharedRows: 1, warnings: ["w"] };
  const dialogs = [
    { kind: "message", title: "t", text: "x" }, { kind: "mod", id: "A" }, { kind: "mod", id: "missing" }, { kind: "overlaps" },
    { kind: "overlaps", id: "A" }, { kind: "duel", key: "A|B", open: { values: true } }, { kind: "duel", key: "gone" }, { kind: "changes" }, { kind: "log" },
    { kind: "test", id: "A" }, { kind: "test", id: "A", result: { checked: ["a"], errors: [{ file: "a", message: "m" }], warnings: [] } },
    ...["new", "update", "same", "older"].map((status) => ({ kind: "add", info: { modFolderName: "A", status } })),
    { kind: "remove" }, { kind: "remove", play: true }, { kind: "legacy", ids: ["x"] }, { kind: "browseItem", id: 7 }, { kind: "setup" }, ...[1, 2, 3].map((n) => ({ kind: "wizard", n })),
  ];
  for (const dlg of dialogs) {
    const html = V.dialog(state({ conflicts, dlg, legacy: [{ id: "x", name: "UE4SS", found: true, paths: [{ rel: "ue4ss", exists: true }] }], browse: { mods: [gb()] } }));
    assert.match(html, /id="dt"/, dlg.kind);
    assert.doesNotMatch(html, /undefined|\[object|NaN/, JSON.stringify(dlg));
  }
});
