const test = require("node:test");
const assert = require("node:assert/strict");
const { findModRoot, describeMod, htmlToText, safeFolderName } = require("../lib/gamebanana");
const { bulkEnabledMods } = require("../lib/modUtils");

test("findModRoot finds bare paks, manifests and content folders", () => {
  assert.deepEqual(findModRoot(["a_P.pak", "a_P.ucas", "a_P.utoc"]), { root: "", hasManifest: false });
  assert.deepEqual(findModRoot(["My Mod\\manifest.json", "My Mod\\x.pak", "Extras/a.dll"]), {
    root: "My Mod",
    hasManifest: true,
  });
  assert.deepEqual(findModRoot(["M/datatables/DT.json"]), { root: "M", hasManifest: false });
  assert.deepEqual(findModRoot(["Assets/assets/a.uasset", "Assets/readme.txt"]), { root: "Assets", hasManifest: false });
  assert.deepEqual(findModRoot(["assets/a.uasset"]), { root: "", hasManifest: false });
});

test("findModRoot refuses non-mods and ambiguous archives", () => {
  assert.equal(findModRoot(["voice/a.wav", "readme.txt"]), null);
  assert.equal(findModRoot(["a_P.pak"]), null);
  const trio = (dir) => ["pak", "ucas", "utoc"].map((ext) => `${dir}/x_P.${ext}`);
  assert.equal(findModRoot([...trio("Red"), ...trio("Blue")]), null);
});

test("htmlToText keeps text and breaks, drops tags", () => {
  assert.equal(htmlToText("<p>A &amp; B</p><ul><li>x</li></ul>&#39;q&#39;<script>"), "A & B\n- x\n'q'");
});

test("safeFolderName makes names Windows accepts", () => {
  assert.equal(safeFolderName('Gojo: "Six Eyes"?', 1), "Gojo Six Eyes");
  assert.equal(safeFolderName("...", 7), "GameBanana 7");
  assert.equal(safeFolderName("CON", 7), "GameBanana 7");
});

test("describeMod marks spoilers and files that can't be installed", () => {
  const mod = describeMod(
    { _idRow: 5, _sName: "Yuki [Manga Spoilers]", _aSubmitter: { _sName: "x" } },
    { _aFiles: [{ _idRow: 9, _sFile: "a.rar", _nFilesize: 3, _sAvResult: "clean" }, { _idRow: 8, _sFile: "b.exe", _nFilesize: 3 }] },
    new Map([[9, ["a.pak", "a.ucas", "a.utoc"]]]),
  );
  assert.equal(mod.title, "Yuki");
  assert.equal(mod.warning, "Manga spoilers");
  assert.deepEqual(mod.files.map((f) => f.installable), [true, false]);
});

test("turn all on/off leaves locked mods alone", () => {
  const config = { enabledMods: ["A", "B"], lockedMods: ["B", "C"] };
  assert.deepEqual(bulkEnabledMods(["A", "B", "C", "D"], config, false), ["B"]);
  assert.deepEqual(bulkEnabledMods(["A", "B", "C", "D"], config, true), ["A", "B", "D"]);
});

test("extractArchive unpacks a zip and keeps escaping entries inside its folder", async (t) => {
  const fs = require("fs");
  const path = require("path");
  const AdmZip = require("adm-zip");
  const { extractArchive } = require("../lib/extractArchive");
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "jjkmm-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const zip = new AdmZip();
  zip.addFile("My Mod/manifest.json", Buffer.from("{}"));
  zip.addFile("evil.txt", Buffer.from("x"));
  zip.getEntry("evil.txt").entryName = "../../evil.txt";
  zip.writeZip(path.join(dir, "a.zip"));
  const out = await extractArchive(dir, "a.zip", "out").catch(() => path.join(dir, "out"));
  assert.ok(fs.existsSync(path.join(out, "My Mod", "manifest.json")));
  assert.ok(!fs.existsSync(path.join(dir, "evil.txt")));
  assert.ok(!fs.existsSync(path.join(dir, "..", "evil.txt")));

  fs.writeFileSync(path.join(dir, "bad.rar"), "not an archive");
  await assert.rejects(extractArchive(dir, "bad.rar", "out2"), /could not be unpacked/);
});

function tempLibrary(t) {
  const fs = require("fs");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "jjkmm-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  return { dir, write, read: (rel) => fs.readFileSync(path.join(dir, rel), "utf8"), list: () => fs.readdirSync(dir).sort() };
}

test("a failed update puts the old mod back; startup restores and clears work folders", async (t) => {
  const path = require("path");
  const { replaceFolder, cleanUpWorkFolders } = require("../lib/workFolders");
  const { dir, write, read, list } = tempLibrary(t);
  write("Foo/a.txt", "old");
  await assert.rejects(replaceFolder(path.join(dir, "missing"), dir, "Foo"));
  assert.equal(read("Foo/a.txt"), "old");
  write("new/a.txt", "new");
  await replaceFolder(path.join(dir, "new"), dir, "Foo");
  assert.equal(read("Foo/a.txt"), "new");
  assert.deepEqual(list(), ["Foo"]);

  write(".jjkmm-old-Bar/a.txt", "saved"); // interrupted between the two moves
  write(".jjkmm-old-Foo/a.txt", "old"); // interrupted after them
  write(".jjkmm-99999999-x/download.zip", "partial");
  write(`.jjkmm-${process.ppid}-x/download.zip`, "another running app");
  await cleanUpWorkFolders(dir);
  assert.deepEqual(list(), [`.jjkmm-${process.ppid}-x`, "Bar", "Foo"]);
  assert.equal(read("Foo/a.txt"), "new");
});

test("a folder only counts as from GameBanana while it's the one installed", async (t) => {
  const fs = require("fs");
  const path = require("path");
  const { folderIdentity, gameBananaLinks } = require("../lib/modUtils");
  const { dir, write } = tempLibrary(t);
  write("Foo/a.txt", "x");
  const config = { gamebananaMods: { Foo: { modId: 1, fileId: 2, folder: await folderIdentity(path.join(dir, "Foo")) } } };
  assert.deepEqual([...(await gameBananaLinks(config, dir))], [["Foo", { modId: 1, fileId: 2 }]]);
  fs.rmSync(path.join(dir, "Foo"), { recursive: true });
  write("Foo/a.txt", "a different mod");
  assert.equal((await gameBananaLinks(config, dir)).size, 0);
});

test("updating from a file keeps the mod's priority", async (t) => {
  const path = require("path");
  const AdmZip = require("adm-zip");
  const { installModFromZip } = require("../lib/installModFromZip");
  const { dir, write, read } = tempLibrary(t);
  write("mods/Foo/manifest.json", '{"version":"1.0","priority":5}');
  const zip = new AdmZip();
  zip.addFile("Foo/manifest.json", Buffer.from('{"version":"2.0","priority":0}'));
  zip.writeZip(path.join(dir, "Foo.zip"));
  const result = await installModFromZip(path.join(dir, "Foo.zip"), path.join(dir, "mods"));
  assert.equal(result.action, "updated");
  assert.deepEqual(JSON.parse(read("mods/Foo/manifest.json")), { version: "2.0", priority: 5 });
});

test("cancelling stops unpacking", async (t) => {
  const { extractArchive } = require("../lib/extractArchive");
  const { dir, write } = tempLibrary(t);
  write("a.zip", "x");
  const controller = new AbortController();
  const done = extractArchive(dir, "a.zip", "out", controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(done, { name: "AbortError" });
});

test("cancelling before unpacking starts doesn't wait for the archive", async (t) => {
  const { extractArchive } = require("../lib/extractArchive");
  const { dir, write } = tempLibrary(t);
  write("a.zip", "x");
  const controller = new AbortController();
  const done = extractArchive(dir, "a.zip", "out", controller.signal);
  controller.abort(); // while the output folder is being made
  await assert.rejects(done, { name: "AbortError" });
});

test("a file that can't be unpacked leaves the installed mod alone", async (t) => {
  const path = require("path");
  const AdmZip = require("adm-zip");
  const { installModFromZip } = require("../lib/installModFromZip");
  const { dir, write, read } = tempLibrary(t);
  write("mods/Foo/manifest.json", '{"version":"1.0"}');
  const zip = new AdmZip();
  zip.addFile("Foo/manifest.json", Buffer.from('{"version":"2.0"}'));
  zip.addFile("Foo/a", Buffer.from("a file"));
  zip.addFile("Foo/a/b.txt", Buffer.from("inside it"));
  zip.writeZip(path.join(dir, "Foo.zip"));
  await assert.rejects(installModFromZip(path.join(dir, "Foo.zip"), path.join(dir, "mods")));
  assert.equal(read("mods/Foo/manifest.json"), '{"version":"1.0"}');
  assert.deepEqual(require("fs").readdirSync(path.join(dir, "mods")), ["Foo"]);
});

test("a mod whose folder is being replaced stays on", async (t) => {
  const fs = require("fs");
  const path = require("path");
  const { listLibraryIds, bulkEnabledMods, syncEnabledModsWithConfig } = require("../lib/modUtils");
  const { dir, write } = tempLibrary(t);
  write("Bar/a.txt", "x");
  write("Foo/a.txt", "x");
  fs.renameSync(path.join(dir, "Foo"), path.join(dir, ".jjkmm-old-Foo"));
  fs.mkdirSync(path.join(dir, ".jjkmm-123-x"));
  const ids = await listLibraryIds(dir);
  assert.deepEqual(ids.sort(), ["Bar", "Foo"]);
  assert.deepEqual(bulkEnabledMods(ids, { enabledMods: ["Foo"], lockedMods: ["Foo"] }, false), ["Foo"]);
  // Nothing to drop, so the config isn't written; only the present mod is returned.
  assert.deepEqual(await syncEnabledModsWithConfig({ enabledMods: ["Bar", "Foo"] }, dir), ["Bar"]);
});

test("GameBanana: mods that fail to load aren't called uninstallable or kept for long", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  let broken = true;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    const answer = (body) => ({ ok: true, url: String(url), json: async () => body, text: async () => body });
    if (url.includes("/Mod/Index")) return answer({ _aRecords: [{ _idRow: 1, _sName: "One" }, { _idRow: 2, _sName: "Two" }], _aMetadata: { _bIsComplete: true } });
    if (broken || url.includes("/Mod/2/")) throw new TypeError("offline");
    if (url.includes("RawFileList")) return answer("a.pak\na.ucas\na.utoc");
    return answer({ _aFiles: [{ _idRow: 9, _sFile: "a.zip", _nFilesize: 3 }, { _idRow: 8, _sFile: "b.exe", _nFilesize: 3 }] });
  };
  const { listMods } = require("../lib/gamebanana");
  await assert.rejects(listMods(), /isn't answering/);
  broken = false;
  calls = 0;
  const [first, second] = await Promise.all([listMods(), listMods({ force: true })]);
  assert.equal(first, second); // one load for both
  assert.equal(calls, 4); // the .exe's contents aren't asked for
  assert.deepEqual(first.map((m) => m.unchecked), [false, true]);
  assert.equal(first[0].files[0].installable, true);
});
