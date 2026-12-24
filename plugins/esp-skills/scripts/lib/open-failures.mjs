// The checks a run of a repository left failing, kept for its next run:
// <esp-skills home>/<repo>/open-failures.json, beside its runs directory.
//
// A run carries a failing check from milestone to milestone (carried_failures
// in state.json). Without this file, the failure ends with the run, and the
// next one finds it again. ship.mjs outcome writes what is still open, the
// next `milestone init` imports it, and clearing it in any run removes it.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { espHome } from "../config.mjs";
import { withLock } from "./lock.mjs";
import { replaceFile } from "./replace-file.mjs";
import { repoName } from "./roots.mjs";

export const OPEN_FAILURES_FILE = "open-failures.json";

/** The file of the repository of `dir`. */
export const openFailuresPath = (dir, env = process.env) =>
  join(espHome(env), repoName(dir), OPEN_FAILURES_FILE);

function read(path) {
  if (!existsSync(path)) return [];
  try {
    const list = JSON.parse(readFileSync(path, "utf8")).failures;
    return Array.isArray(list)
      ? list.filter((f) => typeof f?.command === "string")
      : [];
  } catch {
    return [];
  }
}

/** The open failures earlier runs left: `{ command, reason, run, runs, ... }`. */
export const readOpenFailures = (dir, env = process.env) =>
  read(openFailuresPath(dir, env));

/**
 * Add the `open` failures of `run` (`{ command, reason }`) and drop the
 * `resolved` commands. A failure met again keeps its first date and counts its
 * `runs`. Returns the failures left, and writes only when something changed.
 */
export function syncOpenFailures(
  dir,
  { open = [], resolved = [], run = null, at },
  env = process.env
) {
  const path = openFailuresPath(dir, env);
  if (open.length === 0 && !existsSync(path)) return [];
  mkdirSync(dirname(path), { recursive: true });
  return withLock(path, () => {
    const before = read(path);
    const still = new Set(open.map((f) => f.command));
    const list = before.filter(
      (f) => still.has(f.command) || !resolved.includes(f.command)
    );
    for (const { command, reason } of open) {
      const known = list.find((f) => f.command === command);
      if (!known)
        list.push({
          command,
          reason: reason ?? null,
          run,
          first_seen: at,
          last_seen: at,
          runs: 1
        });
      else if (known.run !== run)
        Object.assign(known, {
          reason: reason ?? known.reason,
          run,
          last_seen: at,
          runs: (known.runs ?? 1) + 1
        });
    }
    replaceFile(path, `${JSON.stringify({ failures: list }, null, 2)}\n`);
    return list;
  });
}
