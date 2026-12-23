/**
 * Unpacks a .zip/.rar/.7z with 7-Zip compiled to WebAssembly, so it works the
 * same on every Windows version. Runs in a child process: 7-Zip is
 * synchronous and would freeze the window.
 *
 * 7-Zip only sees `dir` (mounted as its whole file system), so an archive
 * can't write anywhere else.
 */
const { fork } = require("child_process");
const fs = require("fs/promises");
const path = require("path");

/** Refuse archives that unpack to more than this (zip bombs). */
const MAX_UNPACKED_BYTES = 8 * 1024 * 1024 * 1024;
const TIMEOUT_MS = 15 * 60 * 1000;

/**
 * @param {string} dir          Folder holding the archive.
 * @param {string} archiveName  File name inside `dir`.
 * @param {string} outName      New subfolder of `dir` to unpack into.
 * @param {AbortSignal} [signal]  Stops unpacking.
 * @returns {Promise<string>}   Absolute path of the unpacked folder.
 */
async function extractArchive(dir, archiveName, outName, signal) {
  signal?.throwIfAborted();
  const out = path.join(dir, outName);
  await fs.mkdir(out);
  signal?.throwIfAborted();
  await new Promise((resolve, reject) => {
    const child = fork(__filename, [dir, archiveName, outName], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    let result = null;
    const timer = setTimeout(() => {
      result = { error: "Unpacking took too long." };
      child.kill();
    }, TIMEOUT_MS);
    // Settles on "close", once the child has let go of the files.
    const stop = () => {
      child.kill();
    };
    signal?.addEventListener("abort", stop, { once: true });
    child.on("message", (message) => {
      result = message;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(signal.reason);
      else if (result && result.ok) resolve();
      else reject(new Error((result && result.error) || "The archive could not be unpacked."));
    });
  });
  return out;
}

async function runInChild(dir, archiveName, outName) {
  const SevenZip = require("7z-wasm");
  let output = [];
  const sevenZip = await SevenZip({
    print: (line) => output.push(line),
    printErr: (line) => output.push(line),
  });
  sevenZip.FS.mkdir("/work");
  sevenZip.FS.mount(sevenZip.NODEFS, { root: dir }, "/work");
  sevenZip.FS.chdir("/work");
  const run = (args) => {
    output = [];
    // Any password: an encrypted archive fails instead of waiting for input.
    const code = sevenZip.callMain([...args, "-p-", "-bd"]);
    if (code) {
      const reason = output.find((line) => /error|wrong password|can not open/i.test(line));
      throw new Error(`The archive could not be unpacked${reason ? ` (${reason.trim()})` : ""}.`);
    }
    return output;
  };

  const total = run(["l", "-slt", archiveName]).reduce((sum, line) => {
    const m = /^Size = (\d+)$/.exec(line);
    return sum + (m ? Number(m[1]) : 0);
  }, 0);
  if (total > MAX_UNPACKED_BYTES) throw new Error("The archive is too large to unpack.");
  run(["x", archiveName, `-o${outName}`, "-y"]);
}

module.exports = { extractArchive, MAX_UNPACKED_BYTES };

if (require.main === module) {
  runInChild(...process.argv.slice(2)).then(
    () => process.send({ ok: true }, () => process.exit(0)),
    (error) => process.send({ error: error instanceof Error ? error.message : String(error) }, () => process.exit(1)),
  );
}
