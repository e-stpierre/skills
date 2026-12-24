#!/usr/bin/env node
// esp-cleanup: delete the old files of finished esp-skills runs.
//
// Two ages, both counted from the end of the run (0 keeps forever):
//   runs.heavy_retention_days  delete everything but the base files
//   runs.retention_days        delete the whole run directory
//
// Rules:
//   - Only a directory with a valid run.json, directly under a runs root, is a
//     run. The roots are those of runs.root for every repository, and the old
//     ~/.esp-skills/runs. An extra root of recap.roots (an archive) is never
//     cleaned
//   - A run is kept whole while it, a child run or its parent is not finished
//   - The config is the defaults and the user file: a repository's own config
//     never decides how long the runs of the others live
//   - A symbolic link or a junction is removed, never followed
//   - A file that cannot be deleted is reported, and the rest goes on
//
// ESP_RUNS_NOW (ISO date-time) fixes the clock, for tests.
// Exit codes: 0 success, 1 a failed deletion or an invalid config, 2 usage.

import {
  chmodSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, expandHome, loadConfig } from "./config.mjs";
import { requireKnownOption } from "./lib/cli-options.mjs";
import { readRunsRoots, realPath } from "./lib/roots.mjs";
import { CHECKS, TERMINAL_RUN_STATUSES } from "./lib/run-files.mjs";
import { RunsError, now } from "./runs.mjs";

const DAY = 86_400_000;

/** Directories that hold child runs, one per <id>. */
const CHILD_DIRS = ["units", "tasks"];

/**
 * The base files of a run: its record, its plan, its state and its findings,
 * which esp-recap and a resume read. Everything else is heavy.
 */
const BASE_FILES = [
  /^(run|ship|state|triage|orchestrate|graph|config\.snapshot)\.json$/,
  /^(decisions|queue)\.jsonl$/,
  /^(summary|notes|request|result|ask-orchestrator)\.md$/,
  /^plan(\.v\d+)?\.md$/,
  /^review-\d+\.(json|md)$/
];

const isBaseFile = (name) => BASE_FILES.some((p) => p.test(name));

function list(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

/** The run.json of a directory, null without one; an error when it is invalid. */
function readRun(dir) {
  let text;
  try {
    text = readFileSync(join(dir, "run.json"), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  const run = JSON.parse(text.replace(/^\uFEFF/, ""));
  const [error] = CHECKS.run(run);
  if (error) throw new Error(`run.json ${error.path}: ${error.message}`);
  return run;
}

/** The child directories of a run: units/<id> and tasks/<id>. */
const childDirs = (dir) =>
  CHILD_DIRS.flatMap((nest) =>
    list(join(dir, nest))
      .filter((e) => e.isDirectory())
      .map((e) => join(dir, nest, e.name))
  );

/** A run and the child runs nested in it, with the end of the last one. */
function readTree(dir) {
  const run = readRun(dir);
  if (!run) return null;
  const ended = Date.parse(run.ended_at ?? run.updated_at ?? run.started_at);
  const tree = {
    dir,
    run,
    finished: TERMINAL_RUN_STATUSES.includes(run.status),
    ended,
    listed: listedChildren(run)
  };
  if (Number.isNaN(ended)) throw new Error("run.json has no valid end date");
  for (const child of childDirs(dir)) {
    const nested = readTree(child);
    if (!nested) continue;
    tree.finished &&= nested.finished;
    tree.ended = Math.max(tree.ended, nested.ended);
    tree.listed.push(...nested.listed);
  }
  return tree;
}

/** Remove one file or link, also a read-only one (git objects on Windows). */
function removeEntry(path, isFile) {
  try {
    unlinkSync(path);
  } catch (err) {
    // chmod follows a link, so it is for files only.
    if (!isFile || (err.code !== "EPERM" && err.code !== "EACCES")) throw err;
    chmodSync(path, 0o666);
    unlinkSync(path);
  }
}

/**
 * Delete `path`, or only count it in a dry run. Adds to `out`: `files`,
 * `bytes` and `errors`. Returns true when nothing is left at `path`.
 */
function remove(path, out, dryRun) {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      let empty = true;
      for (const e of list(path))
        empty = remove(join(path, e.name), out, dryRun) && empty;
      if (empty && !dryRun) rmdirSync(path);
      return empty;
    }
    if (!dryRun) removeEntry(path, stat.isFile());
    out.files++;
    out.bytes += stat.isFile() ? stat.size : 0;
    return true;
  } catch (err) {
    out.errors.push({ path, message: err.message });
    return false;
  }
}

/**
 * Delete a run directory, run.json last: what could not be deleted is still a
 * run, so the next cleanup tries it again.
 */
function removeRun(dir, out, dryRun) {
  let empty = true;
  for (const e of list(dir))
    if (e.name !== "run.json")
      empty = remove(join(dir, e.name), out, dryRun) && empty;
  if (!empty) return;
  remove(join(dir, "run.json"), out, dryRun);
  if (!dryRun && out.errors.length === 0) remove(dir, out, dryRun);
}

/** Delete everything in a run directory but its base files, children included. */
function trim(dir, out, dryRun) {
  for (const e of list(dir)) {
    const path = join(dir, e.name);
    if (e.isFile() && isBaseFile(e.name)) continue;
    if (e.isDirectory() && CHILD_DIRS.includes(e.name)) {
      for (const child of list(path)) {
        const at = join(path, child.name);
        if (child.isDirectory()) trim(at, out, dryRun);
        else remove(at, out, dryRun);
      }
      continue;
    }
    remove(path, out, dryRun);
  }
}

/** The directories of the children a run.json lists, as the disk spells them. */
const listedChildren = (run) =>
  (Array.isArray(run.children) ? run.children : [])
    .filter((child) => typeof child?.path === "string")
    .map((child) => realPath(resolve(expandHome(child.path))));

/**
 * The state of a run with the children outside its directory (epic units),
 * theirs included: `finished` once all are, and `ended` with the last one. A
 * child in `broken` (its run.json cannot be read) counts as not finished.
 */
function withListedChildren(tree, byPath, broken, seen = new Set()) {
  seen.add(tree);
  let { finished, ended } = tree;
  for (const path of tree.listed) {
    if (broken.has(path)) finished = false;
    const child = byPath.get(path);
    if (!child || seen.has(child)) continue;
    const state = withListedChildren(child, byPath, broken, seen);
    finished &&= state.finished;
    ended = Math.max(ended, state.ended);
  }
  return { finished, ended };
}

const days = (n) => (n > 0 ? n * DAY : Infinity);

/**
 * Clean up the runs under `roots`. Returns what was `trimmed` and `deleted`,
 * the unfinished runs past the heavy age (`unfinished`), and the `errors`.
 */
export function cleanup(roots, { heavyDays, retentionDays, dryRun, at }) {
  const trees = [];
  const errors = [];
  const broken = new Set();
  for (const root of roots)
    for (const e of list(root)) {
      if (!e.isDirectory()) continue;
      const dir = join(root, e.name);
      try {
        const tree = readTree(dir);
        if (tree) trees.push(tree);
      } catch (err) {
        errors.push({ path: dir, message: err.message });
        broken.add(realPath(dir));
      }
    }

  // A child outside the directory of its parent (an epic unit) waits for it.
  const held = new Set();
  for (const { finished, listed } of trees)
    if (!finished) for (const path of listed) held.add(path);
  // And the parent waits for that child.
  const byPath = new Map(trees.map((tree) => [realPath(tree.dir), tree]));

  const result = { trimmed: [], deleted: [], unfinished: [] };
  let kept = 0;
  for (const tree of trees) {
    const { dir, run } = tree;
    const { finished, ended } = withListedChildren(tree, byPath, broken);
    const age = at.getTime() - ended;
    const entry = {
      path: dir,
      title: run.title ?? null,
      status: run.status,
      ended_at: new Date(ended).toISOString()
    };
    if (!finished || held.has(realPath(dir))) {
      kept++;
      if (!finished && age > days(heavyDays)) result.unfinished.push(entry);
      continue;
    }
    const whole = age > days(retentionDays);
    if (!whole && age <= days(heavyDays)) {
      kept++;
      continue;
    }
    const out = { files: 0, bytes: 0, errors: [] };
    if (whole) removeRun(dir, out, dryRun);
    else trim(dir, out, dryRun);
    errors.push(...out.errors);
    if (out.files > 0)
      result[whole ? "deleted" : "trimmed"].push({
        ...entry,
        files: out.files,
        bytes: out.bytes
      });
    else kept++;
  }
  const freed = [...result.trimmed, ...result.deleted];
  return {
    dry_run: dryRun,
    heavy_retention_days: heavyDays,
    retention_days: retentionDays,
    roots,
    runs: trees.length,
    kept,
    freed_bytes: freed.reduce((sum, r) => sum + r.bytes, 0),
    ...result,
    errors
  };
}

const USAGE = `Usage: node cleanup.mjs [--dry-run]

Delete the old files of finished runs, in every repository:
  - past runs.heavy_retention_days (default 14): everything but the base files
    (run.json, plans, decisions, summary, notes, state, review findings)
  - past runs.retention_days (default 365): the whole run directory
0 keeps forever. The ages count from the end of the run, and both settings come
from the user config. A run that is not finished is never touched.

Prints { dry_run, heavy_retention_days, retention_days, roots, runs, kept,
freed_bytes, trimmed, deleted, unfinished, errors }: unfinished lists the runs
past the heavy age that were kept because they never ended.

Options:
  --dry-run                 Print what would be deleted, and delete nothing
  --help                    Show this help`;

const KNOWN_OPTIONS = new Set(["dry-run", "help"]);

export function run(argv, env = process.env) {
  const options = {};
  for (const arg of argv) {
    if (arg === "-h") {
      options.help = true;
      continue;
    }
    if (!arg.startsWith("--"))
      throw new RunsError(`Unexpected argument: ${arg}`, 2);
    // "--dry-run=false" is refused as unknown rather than read as a flag.
    requireKnownOption(arg.slice(2), KNOWN_OPTIONS, RunsError);
    options[arg.slice(2)] = true;
  }
  if (options.help) return { output: USAGE, exitCode: 0 };
  const { config } = loadConfig({ userOnly: true, env });
  const output = cleanup(readRunsRoots([config.runs.root], process.cwd()), {
    heavyDays: config.runs.heavy_retention_days,
    retentionDays: config.runs.retention_days,
    dryRun: Boolean(options["dry-run"]),
    at: now(env)
  });
  return { output, exitCode: output.errors.length > 0 ? 1 : 0 };
}

function main() {
  try {
    const { output, exitCode } = run(process.argv.slice(2));
    process.stdout.write(
      `${typeof output === "string" ? output : JSON.stringify(output, null, 2)}\n`
    );
    process.exitCode = exitCode;
  } catch (err) {
    if (!(err instanceof RunsError) && !(err instanceof ConfigError)) throw err;
    process.stderr.write(`cleanup error: ${err.message}\n`);
    process.exitCode = err.exitCode;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
