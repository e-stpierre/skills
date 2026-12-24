// Where the runs and the worktrees live: the one place that knows the default
// roots, the {repo} placeholder and the old locations.
//
// `{repo}` in runs.root, worktrees.root and recap.roots stands for the
// directory-safe name of the repository, the same for a linked worktree and
// its main checkout. A root without it is used as it is, and runs no git.
// The config (and a frozen snapshot of it) keeps the raw placeholder.

import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { expandHome } from "../config.mjs";

export const DEFAULT_RUNS_ROOT = "~/.esp-skills/{repo}/runs";
export const DEFAULT_WORKTREES_ROOT = "~/.esp-skills/{repo}/worktrees";
/** The locations from before {repo}, still read when a root holds it. */
const OLD_RUNS_ROOT = "~/.esp-skills/runs";
const OLD_WORKTREES_ROOT = "~/.esp-skills/worktrees";

const PLACEHOLDER = "{repo}";
/** The name of a directory outside any git repository. */
export const NO_REPO = "no-repo";

export const hasRepo = (pattern) => String(pattern).includes(PLACEHOLDER);

function git(dir, ...args) {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    windowsHide: true
  });
  return r.status === 0 ? r.stdout.trim() : "";
}

const withoutGit = (path) =>
  path
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .replace(/[\\/]+$/, "");

/**
 * The directory-safe name of the repository of `dir` (default: the current
 * directory): the last segment of its origin, else the directory name of its
 * main checkout. `no-repo` when there is no repository.
 */
export function repoName(dir = process.cwd()) {
  const cwd = resolve(expandHome(String(dir)));
  const origin = git(cwd, "remote", "get-url", "origin");
  let name;
  if (origin)
    name = withoutGit(origin)
      .split(/[\\/:]/)
      .at(-1);
  else {
    const common = git(
      cwd,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir"
    );
    name =
      basename(common) === ".git"
        ? basename(dirname(common))
        : withoutGit(basename(common));
  }
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]/gu, "-")
      .replace(/^[.-]+|[.-]+$/g, "") || NO_REPO
  );
}

/**
 * The full identity of the repository of `dir`, to tell apart two that share a
 * repoName: `host/path` of its origin, the same over HTTPS and SSH and without
 * credentials, else the path of its git directory (or of `dir` outside git).
 */
export function repoIdentity(dir = process.cwd()) {
  const cwd = resolve(expandHome(String(dir)));
  const origin = withoutGit(git(cwd, "remote", "get-url", "origin"));
  const [, host, path] =
    /^\w[\w+.-]*:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/+(.+)$/.exec(origin) ??
    /^(?:[^\s/\\]+@)?([^\s/\\:@]{2,}):(?!\/\/)\/*(.+)$/.exec(origin) ??
    [];
  if (host) return `${host}/${path}`.toLowerCase();
  return (
    origin ||
    realPath(
      git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir") || cwd
    )
  );
}

/**
 * `owner/name` of the origin of `dir`, or null when it has none on a host
 * (no repository, no remote, a local path).
 */
export function originRepo(dir = process.cwd()) {
  const origin = git(
    resolve(expandHome(String(dir))),
    "remote",
    "get-url",
    "origin"
  );
  if (!/^(\w[\w+.-]*:\/\/|[^\s/\\]+@[^\s/\\]+:)/.test(origin)) return null;
  if (/^file:/i.test(origin)) return null;
  const parts = withoutGit(origin)
    .replace(/^\w[\w+.-]*:\/\/[^/]+\//, "")
    .replace(/^[^/]*@[^:/]+:/, "")
    .split("/")
    .filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : null;
}

const fill = (pattern, name, home) =>
  resolve(
    expandHome(
      pattern.replaceAll(PLACEHOLDER, () => name),
      home
    )
  );

/** The path of a root for the repository of `dir`. */
export function resolveRoot(pattern, dir, home = homedir()) {
  const raw = String(pattern);
  return fill(raw, hasRepo(raw) ? repoName(dir) : "", home);
}

/** The runs root to write in, for the repository of `dir`. */
export const runsRootOf = (config, dir, home) =>
  resolveRoot(config?.runs?.root ?? DEFAULT_RUNS_ROOT, dir, home);

/** The worktrees root to write in, for the repository of `dir`. */
export const worktreesRootOf = (config, dir, home) =>
  resolveRoot(config?.worktrees?.root ?? DEFAULT_WORKTREES_ROOT, dir, home);

export const oldRunsRoot = (home = homedir()) =>
  resolve(expandHome(OLD_RUNS_ROOT, home));

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function listDir(path) {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}

/** The path as the disk spells it, or the path itself when it cannot be read. */
export function realPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * The first path of each directory: on a case-insensitive file system, two
 * spellings can name the same one.
 */
function uniqueRoots(paths) {
  const byRealPath = new Map();
  for (const path of paths) {
    const real = realPath(path);
    if (!byRealPath.has(real)) byRealPath.set(real, path);
  }
  return [...byRealPath.values()];
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The roots to read for a pattern: with {repo}, the one of the repository of
 * `dir` first, then the existing one of every other repository.
 */
export function expandRoots(pattern, dir, home = homedir()) {
  const raw = String(pattern);
  const own = resolveRoot(raw, dir, home);
  if (!hasRepo(raw)) return [own];
  const segments = resolve(expandHome(raw, home)).split(sep);
  const at = segments.findIndex(hasRepo);
  // The separator at the end keeps "/" and "C:\" absolute.
  const parent = segments.slice(0, at).join(sep) + sep;
  const [prefix, ...rest] = segments[at].split(PLACEHOLDER).map(escapeRegExp);
  const matcher = new RegExp(`^${prefix}(.+)${rest.join("\\1")}$`);
  const others = listDir(parent)
    .map((entry) => matcher.exec(entry)?.[1])
    .filter(Boolean)
    .map((name) => fill(raw, name, home))
    .filter(isDirectory);
  return uniqueRoots([own, ...others]);
}

function readRoots(patterns, old, dir, home) {
  const roots = patterns.flatMap((p) => expandRoots(p, dir, home));
  if (patterns.some(hasRepo)) roots.push(resolve(expandHome(old, home)));
  return uniqueRoots(roots);
}

/** Every runs root to read: those of all repositories, and the old location. */
export const readRunsRoots = (patterns, dir, home = homedir()) =>
  readRoots(patterns.filter(Boolean), OLD_RUNS_ROOT, dir, home);

/** Every root a worktree of esp-skills may be under, the old location included. */
export const knownWorktreesRoots = (config, dir, home = homedir()) =>
  readRoots(
    [config?.worktrees?.root ?? DEFAULT_WORKTREES_ROOT],
    OLD_WORKTREES_ROOT,
    dir,
    home
  );
