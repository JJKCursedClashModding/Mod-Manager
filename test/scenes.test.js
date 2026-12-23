const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, GENERIC, findCharacter, pickScene } = require("../renderer/scenes");

test("every scene has a bundled image, and no image is unused", () => {
  const files = fs.readdirSync(path.join(__dirname, "../renderer/assets/scenes")).sort();
  assert.deepEqual(files, [...CODES, ...GENERIC].map((c) => `${c}.webp`).sort());
});

test("findCharacter reads names from titles, folders and character codes", () => {
  assert.equal(findCharacter("Gojo Rework"), "CP_050");
  assert.equal(findCharacter("GojoRework"), "CP_050");
  assert.equal(findCharacter("better_toji_v2"), "CP_200");
  assert.equal(findCharacter("Satoru Gojo (Student)"), "CP_051");
  assert.equal(findCharacter("CP_210_00 recolor"), "CP_210");
  assert.equal(findCharacter("Mei Mei fix"), "CP_240");
  assert.equal(findCharacter("Sukuna vs Gojo"), "CP_020");
});

test("findCharacter ignores names inside other words and missing text", () => {
  assert.equal(findCharacter("Main Menu"), null);
  assert.equal(findCharacter("Makima"), null);
  assert.equal(findCharacter("CP_999"), null);
  assert.equal(findCharacter(undefined), null);
});

test("pickScene prefers the named character and is otherwise stable", () => {
  assert.equal(pickScene({ id: "mod1", title: "Toji buff" }), "CP_200");
  assert.equal(pickScene({ id: "NanamiMod", title: "Overtime" }), "CP_090");
  const first = pickScene({ id: "FrameData", title: "Frame Data" });
  assert.ok(GENERIC.includes(first));
  assert.equal(pickScene({ id: "FrameData", title: "Renamed" }), first);
  assert.ok(GENERIC.includes(pickScene({})));
});
