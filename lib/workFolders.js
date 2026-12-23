/**
 * Temporary folders inside the mods folder. New files are prepared in one and
 * then moved into place, so a mod is never seen half written.
 */
const fs = require("fs/promises");
const path = require("path");
const { existsAsync, renameWithRetry } = require("./asyncUtils");

/** Never listed as mods. Followed by the app's process id, or by "old-". */
const WORK_DIR_PREFIX = ".jjkmm-";
/** A mod's old folder while its update is moved in: prefix + folder name. */
const BACKUP_PREFIX = `${WORK_DIR_PREFIX}old-`;

/** Makes an empty work folder; the caller removes it with removeWorkFolder. */
const makeWorkFolder = (modsFolder) => fs.mkdtemp(path.join(modsFolder, `${WORK_DIR_PREFIX}${process.pid}-`));
const removeWorkFolder = (dir) =>
  fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});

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
  await removeWorkFolder(backup);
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

module.exports = { WORK_DIR_PREFIX, BACKUP_PREFIX, makeWorkFolder, removeWorkFolder, replaceFolder, cleanUpWorkFolders };
