// The checks a run of a repository left failing, kept for its next run:
// <esp-skills home>/<repo>/open-failures.json, beside its runs directory.
//
// A run carries a failing check from milestone to milestone (carried_failures
// in state.json). Without this file, the failure ends with the run, and the
// next one finds it again. ship.mjs outcome writes what is still open, the
// next `milestone init` imports it, and clearing it in any run removes it.
//
// Two repositories of the same name (alice/app and bob/app) share the file, as
// they share the runs directory: the `repo` of a failure (repoIdentity) tells
// them apart, and a repository only reads and changes its own.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { espHome } from "../config.mjs";
import { withLock } from "./lock.mjs";
import { replaceFile } from "./replace-file.mjs";
import { repoIdentity, repoName } from "./roots.mjs";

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

/** The open failures earlier runs left: `{ repo, command, reason, run, runs, ... }`. */
export function readOpenFailures(dir, env = process.env) {
  const repo = repoIdentity(dir);
  return read(openFailuresPath(dir, env)).filter((f) => f.repo === repo);
}

/**
 * Add the `open` failures of `run` (`{ command, reason }`) and drop the
 * `resolved` commands. A failure met again keeps its first date and counts its
 * `runs`. Returns the failures the repository has left. Those of another
 * repository of the same name stay as they are.
 */
export function syncOpenFailures(
  dir,
  { open = [], resolved = [], run = null, at },
  env = process.env
) {
  const path = openFailuresPath(dir, env);
  if (open.length === 0 && !existsSync(path)) return [];
  const repo = repoIdentity(dir);
  mkdirSync(dirname(path), { recursive: true });
  return withLock(path, () => {
    const all = read(path);
    const others = all.filter((f) => f.repo !== repo);
    const before = all.filter((f) => f.repo === repo);
    const still = new Set(open.map((f) => f.command));
    const list = before.filter(
      (f) => still.has(f.command) || !resolved.includes(f.command)
    );
    for (const { command, reason } of open) {
      const known = list.find((f) => f.command === command);
      if (!known)
        list.push({
          repo,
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
    replaceFile(
      path,
      `${JSON.stringify({ failures: [...others, ...list] }, null, 2)}\n`
    );
    return list;
  });
}
