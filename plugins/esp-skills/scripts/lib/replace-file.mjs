// Atomic replacement of a file that other processes may be reading.
//
// On Windows, a rename over a file that another process has open fails with
// EPERM, EACCES or EBUSY. Readers hold a file for an instant only, so the
// rename is tried again for a bounded time.

import { renameSync, rmSync, writeFileSync } from "node:fs";
import { sleep } from "./lock.mjs";

const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Write `text` to `path` through a temporary file beside it. `rename` replaces
 * fs.renameSync in tests.
 */
export function replaceFile(
  path,
  text,
  { timeoutMs = 5000, rename = renameSync } = {}
) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  const deadline = Date.now() + timeoutMs;
  for (let delay = 1; ; delay = Math.min(delay * 2, 20)) {
    try {
      rename(tmp, path);
      return;
    } catch (err) {
      if (!BUSY.has(err.code) || Date.now() >= deadline) {
        rmSync(tmp, { force: true });
        throw err;
      }
      sleep(delay);
    }
  }
}
