/* Picks the fallback cover (a story-mode scene) for mods without an icon. Shared by
   renderer.js (browser global) and tests (CommonJS); see format.js. */
(function () {
"use strict";

/** Scenes showing one character (assets/scenes/<code>.webp) → names that identify them. */
const CHARACTERS = {
  CP_010: ["yuji", "yuuji", "itadori"],
  CP_020: ["sukuna", "ryomen"],
  CP_030: ["megumi"],
  CP_040: ["nobara", "kugisaki"],
  CP_050: ["gojo", "satoru"],
  CP_051: ["student gojo", "young gojo", "gojo student", "satoru gojo student"],
  CP_060: ["maki"],
  CP_070: ["toge", "inumaki"],
  CP_080: ["panda"],
  CP_090: ["nanami", "kento"],
  CP_100: ["todo", "aoi"],
  CP_110: ["yuta", "yuuta", "okkotsu"],
  CP_120: ["geto", "suguru"],
  CP_121: ["student geto", "young geto", "geto student", "suguru geto student"],
  CP_130: ["mahito"],
  CP_140: ["jogo"],
  CP_150: ["hanami"],
  CP_160: ["eso", "kechizu"],
  CP_170: ["mai"],
  CP_180: ["momo", "nishimiya"],
  CP_190: ["noritoshi", "kamo"],
  CP_200: ["toji"],
  CP_210: ["miwa", "kasumi"],
  CP_220: ["mechamaru"],
  CP_230: ["choso"],
  CP_240: ["mei mei", "meimei"],
  CP_260: ["dagon"],
  CP_270: ["naobito"],
};
const CODES = Object.keys(CHARACTERS);
/** Places and action shots for mods that don't name a character. */
const GENERIC = [
  "banner", "shibuya", "veil", "avenue", "curses", "ink",
  "void", "flash", "classroom", "volcano", "cave", "street",
].map((name) => `scene_${name}`);

/** " gojo rework " from "GojoRework" / "gojo_rework": padded so names match whole words only. */
function toWords(text) {
  const words = String(text ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return ` ${words.join(" ")} `;
}

/** Code of the character `text` names first (longest name wins a tie), or null. */
function findCharacter(text) {
  const explicit = /CP_?(\d{3})(?!\d)/i.exec(String(text ?? ""));
  if (explicit && CHARACTERS[`CP_${explicit[1]}`]) return `CP_${explicit[1]}`;
  const words = toWords(text);
  let best = null;
  for (const code of CODES) {
    for (const name of CHARACTERS[code]) {
      const at = words.indexOf(` ${name} `);
      if (at === -1) continue;
      if (!best || at < best.at || (at === best.at && name.length > best.length)) {
        best = { code, at, length: name.length };
      }
    }
  }
  return best ? best.code : null;
}

/**
 * Scene for a mod: the character its title or folder names, otherwise a
 * generic one picked from the folder name so it stays the same between launches.
 */
function pickScene(mod) {
  const id = String(mod?.id ?? "");
  const named = findCharacter(mod?.title) || findCharacter(id);
  if (named) return named;
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return GENERIC[h % GENERIC.length];
}

const RendererScenes = { CODES, GENERIC, findCharacter, pickScene };
if (typeof module !== "undefined" && module.exports) {
  module.exports = RendererScenes;
} else {
  globalThis.RendererScenes = RendererScenes;
}
})();
