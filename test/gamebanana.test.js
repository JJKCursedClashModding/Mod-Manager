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
    { _aFiles: [{ _idRow: 9, _sFile: "a.rar", _nFilesize: 3, _sAvResult: "clean" }, { _idRow: 8, _sFile: "b.exe" }] },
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
