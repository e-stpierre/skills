#!/usr/bin/env node
// esp-skills worktree setup.
//
// Prepares a linked worktree from the main checkout of its repository, in this
// order:
//
//   1. Copy: the files .worktreeinclude matches, when git also ignores them
//   2. Link: each path of worktrees.setup.link, shared with the main checkout
//      (a junction for a folder on Windows, a symbolic link elsewhere). A file
//      is copied on Windows, where file links need extra rights
//   3. Run: the commands of worktrees.setup.run, inside the worktree
//
// Nothing that exists in the worktree is replaced, and a command that succeeded
// runs again only with --force, so a setup that failed continues at the failed
// step. What the setup did is recorded in the git directory of the worktree
// (<main>/.git/worktrees/<name>/), which leaves the worktree clean and goes
// away with it: esp-worktree-setup.json (readSetupState) and
// esp-worktree-setup.log, the output of the commands.
//
// git sees a symbolic link to a folder as a file, so the `assets/` pattern of a
// .gitignore does not match the link, and a commit could include it. Such a
// path is added to info/exclude, which all worktrees of the repository share.
// The main checkout already ignores it, so nothing changes there.
//
// On Windows, `git worktree remove` enters a junction and deletes the shared
// files. A worktree is locked before its first link is created, and on Windows
// before its first command, which may create links too. git then refuses to
// remove or prune it, and removeWorktree (--remove) is the way to do it.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertValid,
  deepMerge,
  dropRemovedKeys,
  expandHome,
  loadConfig
} from "./config.mjs";
import { requireKnownOption } from "./lib/cli-options.mjs";
import { killTree } from "./lib/codex.mjs";
import { withLock } from "./lib/lock.mjs";
import { replaceFile } from "./lib/replace-file.mjs";

export const INCLUDE_FILE = ".worktreeinclude";
const PROJECT_CONFIG = ".esp-skills/config.json";
export const STATE_FILE = "esp-worktree-setup.json";
export const LOG_FILE = "esp-worktree-setup.log";
/** Bytes of command output kept in an error. */
const TAIL_BYTES = 4000;
/** Links that the CLI names after a removal. */
const MAX_NAMED_LINKS = 20;
const WINDOWS = process.platform === "win32";
/** Starts the reason of the git lock that the setup puts on a worktree. */
const LOCK_PREFIX = "esp-skills worktree setup: ";

/**
 * `result`, when set, is the JSON output of a setup that started and failed,
 * and `log` the file with the whole output of the command that failed.
 */
export class SetupError extends Error {
  constructor(message, exitCode = 1, log = null) {
    super(message);
    this.name = "SetupError";
    this.exitCode = exitCode;
    this.log = log;
    this.result = null;
  }
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Run git; an exit code outside `ok` throws. */
function git(cwd, args, { input, ok = [0] } = {}) {
  const res = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024
  });
  if (res.error)
    throw new SetupError(`git could not run in ${cwd}: ${res.error.message}`);
  if (!ok.includes(res.status))
    throw new SetupError(
      `git ${args[0]} failed in ${cwd}: ${(res.stderr || res.stdout).trim()}`
    );
  return res.stdout;
}

const splitNul = (text) => text.split("\0").filter(Boolean);

/** The root, git directory and shared git directory of a checkout. */
function checkout(path) {
  const dir = resolve(expandHome(String(path)));
  if (!existsSync(dir)) throw new SetupError(`Directory not found: ${dir}`);
  const [root, gitDir, commonDir] = git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir"
  ]).split(/\r?\n/);
  return {
    dir,
    root: resolve(root),
    gitDir: resolve(gitDir),
    commonDir: resolve(commonDir)
  };
}

/** The reason of the git lock of a worktree, or null when it has none. */
function lockOf(gitDir) {
  const file = join(gitDir, "locked");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

/** Why the setup locks a worktree; git prints it when it refuses a removal. */
const lockReason = (worktree, projectDir) =>
  `${LOCK_PREFIX}git can delete the files its links lead to. Remove it with: ${removeCommand(worktree, projectDir)}`;

/** The shell command that removes a worktree safely. */
export const removeCommand = (worktree, projectDir) =>
  `node "${fileURLToPath(import.meta.url)}" --remove --worktree "${worktree}" --project-dir "${projectDir}"`;

const lockWorktree = (main, worktree, reason) =>
  git(main, ["worktree", "lock", "--reason", reason, worktree]);

/** Whether `path` is still the worktree whose git directory is `gitDir`. */
function isWorktree(path, gitDir) {
  try {
    return checkout(path).gitDir === gitDir;
  } catch {
    return false;
  }
}

/** The paths git ignores in a checkout. A tracked path is never ignored. */
function ignoredPaths(root, paths) {
  if (paths.length === 0) return new Set();
  return new Set(
    splitNul(
      git(root, ["check-ignore", "-z", "--stdin"], {
        input: paths.map((p) => `${p}\0`).join(""),
        ok: [0, 1]
      })
    )
  );
}

/**
 * Make the worktree ignore `paths`, which do not exist in it yet: git then
 * judges them as it judges a link, where an `assets/` pattern does not match.
 */
function ensureIgnored(ctx, paths) {
  const missing = () => {
    const ignored = ignoredPaths(ctx.worktree, paths);
    return paths.filter((p) => !ignored.has(p));
  };
  const add = missing();
  if (add.length === 0) return;
  const file = join(ctx.commonDir, "info", "exclude");
  mkdirSync(dirname(file), { recursive: true });
  withLock(file, () => {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const known = new Set(text.split(/\r?\n/));
    const lines = add
      .map((p) => `/${p.replace(/[\\*?[\]]/g, "\\$&").replace(/ $/, "\\ ")}`)
      .filter((line) => !known.has(line));
    if (lines.length === 0) return;
    const start = text === "" || text.endsWith("\n") ? "" : "\n";
    appendFileSync(file, `${start}${lines.join("\n")}\n`, "utf8");
  });
  const left = missing();
  if (left.length > 0)
    throw new SetupError(
      `${left[0]} cannot be ignored in the worktree: a .gitignore rule includes it again`
    );
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const statOf = (path, stat = statSync) => {
  try {
    return stat(path, { bigint: true });
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
};
const entryOf = (path) => statOf(path, lstatSync);
/** What a link leads to, or null when that cannot be read. */
const statOrNull = (path) => {
  try {
    return statOf(path);
  } catch {
    return null;
  }
};

/** Whether two paths lead to the same file or folder, through links. */
function sameTarget(a, b) {
  const [x, y] = [statOf(a), statOf(b)];
  return x !== null && y !== null && x.dev === y.dev && x.ino === y.ino;
}

/** Whether `path` is one of `parents` or below one. */
const isUnder = (path, parents) =>
  parents.some((p) => path === p || path.startsWith(`${p}/`));

/** Whether a parent folder of `path` is a link: writing there leaves `root`. */
function isBehindLink(root, path) {
  const parts = path.split("/").slice(0, -1);
  return parts.some((_, i) =>
    entryOf(join(root, ...parts.slice(0, i + 1)))?.isSymbolicLink()
  );
}

/**
 * Copy files of the main checkout that the worktree does not have. The path
 * being copied is in the state, so a copy that was cut is done again.
 */
function copyFiles(ctx, paths) {
  const wanted = [];
  for (const path of paths) {
    if (isBehindLink(ctx.worktree, path)) {
      ctx.result.warnings.push(`${path}: not copied, its folder is a link`);
      continue;
    }
    if (ctx.state.copying === path)
      rmSync(join(ctx.worktree, path), { force: true });
    if (entryOf(join(ctx.worktree, path))) continue;
    if (!statOf(join(ctx.projectDir, path))?.isFile()) {
      ctx.result.warnings.push(`${path}: not copied, it is not a file`);
      continue;
    }
    wanted.push(path);
  }
  ensureIgnored(ctx, wanted);
  for (const path of wanted) {
    const target = join(ctx.worktree, path);
    ctx.state.copying = path;
    ctx.save();
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(ctx.projectDir, path), target);
    ctx.result.copied.push(path);
  }
  ctx.state.copying = null;
}

/** Files .worktreeinclude matches, that git ignores and no link covers. */
function includedFiles(ctx, links) {
  let file = join(ctx.projectDir, INCLUDE_FILE);
  // git reads the patterns from a file: those of --config-ref get their own.
  const fromRef = ctx.include !== null;
  if (fromRef) {
    file = join(ctx.gitDir, "esp-worktree-include");
    writeFileSync(file, ctx.include, "utf8");
  } else if (!statOf(file)?.isFile()) return [];
  let matched;
  try {
    matched = splitNul(
      git(ctx.projectDir, [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        `--exclude-from=${file}`
      ])
    );
  } finally {
    if (fromRef) rmSync(file, { force: true });
  }
  const ignored = ignoredPaths(ctx.projectDir, matched);
  return matched.filter((p) => ignored.has(p) && !isUnder(p, links));
}

/**
 * The links to make, checked before anything changes: { path, folder }. A
 * missing source, or a path that the worktree already has, is a warning.
 */
function planLinks(ctx) {
  const { projectDir, worktree, result } = ctx;
  const all = [
    ...new Set(
      (ctx.setup.link ?? []).map((p) => posix.normalize(p).replace(/\/$/, ""))
    )
  ];
  const links = [];
  for (const path of all) {
    if (path === "." || /^(\.\.|\.git)(\/|$)/i.test(path))
      throw new SetupError(`${path} cannot be linked`);
    const listed = (root, ...args) =>
      git(root, ["ls-files", "-z", ...args, "--", `:(literal)${path}`]) !== "";
    if (listed(projectDir) || listed(worktree))
      throw new SetupError(
        `${path} is tracked by git: only an ignored path can be linked`
      );
    if (
      isUnder(
        path,
        all.filter((p) => p !== path)
      )
    ) {
      result.warnings.push(`${path}: a link to a parent folder covers it`);
      continue;
    }
    const source = statOf(join(projectDir, path));
    if (!source) {
      result.warnings.push(`${path}: not linked, missing in ${projectDir}`);
      continue;
    }
    if (listed(projectDir, "--others", "--exclude-standard"))
      throw new SetupError(
        `${path} is not ignored by git: add it to .gitignore to link it`
      );
    if (isBehindLink(worktree, path))
      throw new SetupError(`${path}: its folder in the worktree is a link`);
    links.push({ path, folder: source.isDirectory() });
  }
  return links;
}

/**
 * Lock the worktree when it has or gets a link of the setup. On Windows, its
 * commands count too: an install can make a junction, which git enters.
 */
function ensureLocked(ctx, linking) {
  const { state, setup } = ctx;
  const runs = (setup.run ?? []).length > 0 || state.commands.length > 0;
  if (!linking && state.links.length === 0 && !(WINDOWS && runs)) return;
  const lock = lockOf(ctx.gitDir);
  if (lock === null)
    lockWorktree(
      ctx.projectDir,
      ctx.worktree,
      lockReason(ctx.worktree, ctx.projectDir)
    );
  else if (!lock.startsWith(LOCK_PREFIX))
    ctx.result.warnings.push(
      `the worktree is already locked${lock ? ` (${lock})` : ""}: once unlocked, remove it only with worktree-setup.mjs --remove`
    );
}

/** Create the links the worktree does not have, after locking it. */
function linkPaths(ctx, links) {
  const wanted = links.filter(({ path }) => {
    const target = join(ctx.worktree, path);
    if (!entryOf(target)) return true;
    if (!sameTarget(target, join(ctx.projectDir, path)))
      ctx.result.warnings.push(
        `${path}: not linked, the worktree already has another one`
      );
    return false;
  });
  ensureIgnored(
    ctx,
    wanted.map((l) => l.path)
  );
  ensureLocked(ctx, wanted.length > 0);
  for (const { path, folder } of wanted) {
    const target = join(ctx.worktree, path);
    const source = join(ctx.projectDir, path);
    // Recorded first: a removal must know every link that may exist.
    if (!ctx.state.links.some((l) => l.path === path))
      ctx.state.links.push({ path, source });
    ctx.save();
    mkdirSync(dirname(target), { recursive: true });
    const type = WINDOWS ? "junction" : folder ? "dir" : "file";
    symlinkSync(source, target, type);
    ctx.result.linked.push(path);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** The end of what a command wrote to the log, from byte `start`. */
function tailOf(fd, start) {
  const size = fstatSync(fd).size;
  const from = Math.max(start, size - TAIL_BYTES);
  const buffer = Buffer.alloc(size - from);
  readSync(fd, buffer, 0, buffer.length, from);
  return buffer
    .toString("utf8")
    .replace(/^\uFFFD+/, "")
    .trim();
}

/**
 * Run one shell command. Its output goes to the log file, not to a pipe: a
 * process it leaves behind cannot keep the setup waiting.
 */
function execute(command, { cwd, log, timeoutMs }) {
  const fd = openSync(log, "a+");
  const start = fstatSync(fd).size;
  return new Promise((done) => {
    let timedOut = false;
    let timer = null;
    const finish = (code, error = null) => {
      clearTimeout(timer);
      const output = tailOf(fd, start);
      closeSync(fd);
      done({ code, error, timedOut, output });
    };
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      detached: !WINDOWS
    });
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.once("error", (err) => finish(null, err));
    child.once("exit", (code, signal) =>
      finish(code, signal ? new Error(`killed by ${signal}`) : null)
    );
  });
}

/** Run the commands after the ones that already succeeded, in order. */
async function runCommands(ctx, { deadline, force }) {
  const commands = ctx.setup.run ?? [];
  const { state, result } = ctx;
  const changed = state.commands.findIndex((c, i) => c.run !== commands[i]);
  if (force) state.commands = [];
  else if (changed !== -1) state.commands.length = changed;
  for (const done of state.commands)
    result.commands.push({ ...done, status: "skipped" });
  const log = join(ctx.gitDir, LOG_FILE);
  const pending = commands.slice(state.commands.length);
  if (pending.length > 0) rmSync(log, { force: true });
  for (const command of pending) {
    ctx.step = command;
    const started = Date.now();
    const res = await execute(command, {
      cwd: ctx.worktree,
      log,
      timeoutMs: Math.max(deadline - started, 1)
    });
    const entry = { run: command, duration_ms: Date.now() - started };
    const ok = res.code === 0 && !res.error && !res.timedOut;
    result.commands.push({ ...entry, status: ok ? "done" : "failed" });
    if (!ok) {
      const reason = res.timedOut
        ? "reached the time limit of the setup (worktrees.setup.timeout_minutes)"
        : `failed (${res.error ? res.error.message : `exit code ${res.code}`})`;
      throw new SetupError(
        `Command \`${command}\` ${reason}${res.output ? `:\n${res.output}` : ""}`,
        1,
        log
      );
    }
    state.commands.push(entry);
    ctx.save();
  }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const readState = (gitDir) => {
  const path = join(gitDir, STATE_FILE);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};

/**
 * What the setup recorded for a worktree, or null when it never ran there:
 * { status: running|done|failed, copying, links: [{ path, source }],
 * commands: [{ run, duration_ms }] }. `links` are the links it created, with
 * `path` relative to the worktree; `commands` the ones that succeeded.
 */
export function readSetupState(worktree) {
  return readState(checkout(worktree).gitDir);
}

/**
 * The setup files committed at `ref`: the worktrees.setup of the project
 * configuration ({} without one) and the text of .worktreeinclude (null
 * without one).
 */
function setupAt(root, ref) {
  const commit = git(
    root,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    { ok: [0, 1, 128] }
  ).trim();
  if (!commit) throw new SetupError(`No commit ${ref} in ${root}`);
  const show = (path) =>
    git(root, ["ls-tree", "--name-only", commit, "--", path]).trim()
      ? git(root, ["show", `${commit}:${path}`])
      : null;
  const include = show(INCLUDE_FILE);
  const text = show(PROJECT_CONFIG);
  if (text === null) return { include, setup: {} };
  const source = `${PROJECT_CONFIG} at ${ref}`;
  let config;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new SetupError(`${source}: invalid JSON (${err.message})`);
  }
  assertValid(dropRemovedKeys(config), source);
  return { include, setup: config.worktrees?.setup ?? {} };
}

/**
 * Set up a worktree. `setup` (the worktrees.setup configuration) defaults to
 * the one of the project directory, and `timeoutMs` to its timeout_minutes.
 * With `configRef`, the setup files committed there win over both.
 * Returns the JSON output of the script; a failure throws a SetupError.
 */
export async function setupWorktree(
  { worktree, projectDir, setup, runDir, configRef, force = false, timeoutMs },
  env = process.env
) {
  const main = checkout(projectDir);
  const linked = checkout(worktree);
  if (!sameTarget(linked.dir, linked.root))
    throw new SetupError(`Not the root of a worktree: ${linked.dir}`);
  if (linked.gitDir === linked.commonDir)
    throw new SetupError(`Not a linked worktree: ${linked.dir}`);
  if (!sameTarget(linked.commonDir, main.commonDir))
    throw new SetupError(`${linked.dir} is not a worktree of ${main.root}`);
  if (sameTarget(linked.root, main.root))
    throw new SetupError("The worktree and the project directory are the same");
  const committed = configRef
    ? setupAt(main.root, configRef)
    : { include: null, setup: {} };
  const declared = deepMerge(
    setup ??
      loadConfig({ projectDir: main.root, runDir, env }).config.worktrees
        .setup ??
      {},
    committed.setup
  );
  const deadline =
    Date.now() + (timeoutMs ?? (declared.timeout_minutes ?? 15) * 60_000);

  const result = {
    status: "done",
    worktree: linked.root,
    project_dir: main.root,
    copied: [],
    linked: [],
    commands: [],
    warnings: []
  };
  const state = {
    links: [],
    commands: [],
    copying: null,
    ...readState(linked.gitDir),
    status: "running"
  };
  const ctx = {
    worktree: linked.root,
    projectDir: main.root,
    gitDir: linked.gitDir,
    commonDir: linked.commonDir,
    setup: declared,
    include: committed.include,
    state,
    result,
    step: "link",
    save: () =>
      replaceFile(
        join(linked.gitDir, STATE_FILE),
        `${JSON.stringify(state, null, 2)}\n`
      )
  };
  try {
    ctx.save();
    const links = planLinks(ctx);
    const asCopy = (l) => WINDOWS && !l.folder;
    ctx.step = "copy";
    copyFiles(ctx, [
      ...includedFiles(
        ctx,
        links.map((l) => l.path)
      ),
      ...links.filter(asCopy).map((l) => l.path)
    ]);
    ctx.step = "link";
    linkPaths(
      ctx,
      links.filter((l) => !asCopy(l))
    );
    await runCommands(ctx, { deadline, force });
    state.status = "done";
    ctx.save();
    return result;
  } catch (err) {
    const error =
      err instanceof SetupError
        ? err
        : new SetupError(`${ctx.step}: ${err.message}`);
    error.result = {
      ...result,
      status: "failed",
      error: { step: ctx.step, message: error.message, log: error.log }
    };
    state.status = "failed";
    try {
      ctx.save();
    } catch {
      // The first error is the one to report; the state stays `running`.
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

/**
 * The tracked symbolic links of a worktree, without the ones whose changes git
 * hides: tag `S` (--skip-worktree) or a lowercase one (--assume-unchanged).
 */
function trackedLinks(root) {
  return new Set(
    splitNul(git(root, ["ls-files", "-s", "-v", "-z"]))
      .filter((line) => /^[A-RT-Z] 120000 /.test(line))
      .map((line) => line.slice(line.indexOf("\t") + 1))
  );
}

/**
 * Every link below `root`, as paths relative to it, without entering one. Only
 * links cost a stat, so a large node_modules is one read per folder. A folder
 * that cannot be read throws: what it holds is unknown.
 */
function findLinks(root) {
  const { dev } = lstatSync(root);
  const found = [];
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop();
    for (const entry of readdirSync(join(root, folder), {
      withFileTypes: true
    })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) folders.push(path);
      // Windows: also what is no link, as a cloud folder or a mounted volume.
      else if (entry.isSymbolicLink()) {
        const stat = lstatSync(join(root, path));
        if (stat.isSymbolicLink()) found.push(path);
        else if (stat.isDirectory()) {
          if (stat.dev !== dev)
            throw new SetupError(`${path} leads to another volume`);
          folders.push(path);
        }
      }
    }
  }
  return found;
}

/**
 * The links to remove before git runs: { path, link, to, type }, with what
 * symlinkSync needs to create each one again. They are the links the setup
 * recorded and, on Windows, every other one: git enters a junction there. It
 * then deletes what a junction to the outside leads to, and fails halfway on
 * one to a folder of the worktree that it already deleted. A tracked link is
 * left to git, which would see its absence as a change. With `force`, or when
 * git hides its changes, that does not matter, and a junction may have replaced
 * it.
 */
function linksToRemove(root, gitDir, force) {
  const paths = new Set();
  for (const { path } of readState(gitDir)?.links ?? []) {
    const parts = String(path).split("/");
    if (parts.some((p) => p === ".." || p === "") || isAbsolute(path)) continue;
    if (!isBehindLink(root, path)) paths.add(path);
  }
  if (WINDOWS) {
    const tracked = force ? new Set() : trackedLinks(root);
    for (const path of findLinks(root)) if (!tracked.has(path)) paths.add(path);
  }
  const links = [];
  for (const path of paths) {
    const link = join(root, path);
    if (!entryOf(link)?.isSymbolicLink()) continue;
    const to = readlinkSync(link);
    let type = "file";
    if (!statOrNull(link)?.isFile())
      type = WINDOWS && isAbsolute(to) ? "junction" : "dir";
    links.push({ path, link, to, type });
  }
  return links;
}

/** Remove a link as a link, never what it leads to. */
function unlink(link) {
  try {
    unlinkSync(link);
  } catch (err) {
    if (!(WINDOWS && err.code === "EPERM")) throw err;
    rmdirSync(link); // not recursive
  }
}

/**
 * The linked worktree to remove: { exists, root, gitDir, lock }. `lock` is the
 * reason of its git lock, or null when it has none. Throws when `target` is
 * not a linked worktree of the repository of `main`.
 */
function worktreeToRemove(target, main) {
  if (existsSync(target)) {
    const { dir, root, gitDir, commonDir } = checkout(target);
    if (
      !sameTarget(dir, root) ||
      gitDir === commonDir ||
      !sameTarget(commonDir, checkout(main).commonDir)
    )
      throw new SetupError("not a linked worktree of this repository");
    return { exists: true, root, gitDir, lock: lockOf(gitDir) };
  }
  // Only git still knows it: `worktree <path>`, then maybe `locked <reason>`,
  // where git quotes a reason with special characters.
  const key = (path) => (WINDOWS ? resolve(path).toLowerCase() : resolve(path));
  const entry = git(main, ["worktree", "list", "--porcelain"])
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/))
    .find(([first]) => key(first.replace(/^worktree /, "")) === key(target));
  const line = entry?.find((l) => /^locked( |$)/.test(l));
  const lock = line ? line.slice(7).replace(/^"/, "") : null;
  return { exists: false, root: target, gitDir: null, lock };
}

/**
 * Remove a linked worktree, the one place that does it. Its links are removed
 * first, as links, so that git cannot follow one and delete shared files (see
 * linksToRemove); then the lock of the setup; then `git worktree remove` runs
 * (`force` is git's --force: a dirty worktree is removed too). A lock that the
 * setup did not make blocks the removal, also with `force`. When anything
 * fails before git, git does not run. When git refuses, the lock and the links
 * are put back, so a kept worktree keeps its links. When git fails halfway,
 * the folder that is left is no worktree any more: it gets no link back.
 * Returns { ok, unlinked: [path], error }, where `unlinked` are the links that
 * are gone, with `leftover: true` after a removal that git left half done; it
 * never throws.
 */
export function removeWorktree({ worktree, projectDir, force = false }) {
  const target = resolve(expandHome(String(worktree)));
  const main = resolve(expandHome(String(projectDir)));
  const unlinked = [];
  let found = null;
  let unlocked = false;
  /** Put the lock and the links back; the lock first, as in a setup. */
  const keep = (error) => {
    const problems = [];
    const left = [];
    try {
      if (unlocked)
        lockWorktree(main, target, found.lock || lockReason(target, main));
      for (const l of unlinked.toReversed()) {
        try {
          symlinkSync(l.to, l.link, l.type);
        } catch (err) {
          left.push(l);
          problems.push(err.message);
        }
      }
    } catch (err) {
      left.push(...unlinked);
      problems.push(err.message);
    }
    const note =
      problems.length > 0
        ? `. The worktree is kept without ${left.length} of its links: ${problems[0]}`
        : "";
    return {
      ok: false,
      unlinked: left.map((l) => l.path),
      error: `${error}${note}`
    };
  };
  try {
    found = worktreeToRemove(target, main);
    if (found.lock !== null && !found.lock.startsWith(LOCK_PREFIX))
      return keep(
        `${target} is locked${found.lock ? ` (${found.lock})` : ""}: run git worktree unlock first`
      );
    if (found.exists)
      for (const link of linksToRemove(found.root, found.gitDir, force)) {
        unlink(link.link);
        unlinked.push(link);
      }
  } catch (err) {
    return keep(`Could not unlink ${target}: ${err.message}`);
  }
  try {
    if (found.lock !== null) {
      git(main, ["worktree", "unlock", target]);
      unlocked = true;
    }
    git(main, ["worktree", "remove", ...(force ? ["--force"] : []), target]);
  } catch (err) {
    if (!found.exists || isWorktree(target, found.gitDir))
      return keep(err.message);
    return {
      ok: false,
      leftover: true,
      unlinked: unlinked.map((l) => l.path),
      error: `${err.message}. ${target} is no longer a worktree, but git could not delete all of it (a program may use the folder). Its links are removed: the folder can be deleted`
    };
  }
  return { ok: true, unlinked: unlinked.map((l) => l.path), error: null };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: worktree-setup.mjs --worktree <path> --project-dir <repo> [--run-dir <path>] [--force]
       worktree-setup.mjs --remove --worktree <path> --project-dir <repo> [--force]

Prepares a linked worktree from the main checkout of its repository: copies the
ignored files that ${INCLUDE_FILE} matches, links the paths of
worktrees.setup.link, then runs the commands of worktrees.setup.run inside the
worktree. A worktree with links is locked (git worktree lock), and on Windows
also one with commands, which may make links: git alone could delete the linked
files, so remove it with --remove. What the worktree already has is kept, and a
command that succeeded does not run again.

Options:
  --worktree <path>       Linked worktree to prepare (required)
  --project-dir <repo>    Main checkout: the source of the files and of the
                          configuration (required)
  --remove                Remove the worktree instead: unlink its links (on
                          Windows also the ones a command made), unlock it, then
                          git worktree remove. A dirty worktree is kept, with
                          its links and its lock, and so is one that you locked
  --run-dir <path>        Read worktrees.setup from the frozen config snapshot of
                          this run instead of the live configuration
  --config-ref <ref>      Read .worktreeinclude and the worktrees.setup keys of
                          .esp-skills/config.json as committed at this ref, over
                          the ones above: a setup merged after the run started
  --force                 Setup: run every command again. With --remove: git
                          worktree remove --force, which drops a dirty worktree
  --help                  Show this help

Output: { status: done|failed, worktree, project_dir, copied: [path],
  linked: [path], commands: [{ run, duration_ms, status: done|skipped|failed }],
  warnings: [text], error: { step, message, log } (failed only) }

With --remove, the output is { status: removed|kept|leftover, worktree,
  unlinked: [path], unlinked_count, error }, with at most ${MAX_NAMED_LINKS} paths in
  unlinked. Exit code 1 means kept, or leftover: git removed the worktree but
  not all of its folder, which can be deleted.

Exit codes: 0 done; 1 failed (the reason is also on stderr); 2 usage error.`;

const BOOLEAN_OPTIONS = new Set(["force", "remove", "help"]);
const KNOWN = new Set([
  "worktree",
  "project-dir",
  "run-dir",
  "config-ref",
  ...BOOLEAN_OPTIONS
]);

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] === "-h" ? "--help" : argv[i];
    if (!arg.startsWith("--"))
      throw new SetupError(`Unexpected argument: ${arg}`, 2);
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    requireKnownOption(key, KNOWN, SetupError);
    if (BOOLEAN_OPTIONS.has(key)) {
      if (eq !== -1) throw new SetupError(`--${key} takes no value`, 2);
      options[key] = true;
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (!value) throw new SetupError(`--${key} requires a value`, 2);
    options[key] = value;
  }
  return options;
}

export async function run(argv, env = process.env) {
  const options = parseArgs(argv);
  if (options.help) return USAGE;
  for (const key of ["worktree", "project-dir"])
    if (!options[key]) throw new SetupError(`--${key} is required`, 2);
  if (options.remove) {
    const result = removeWorktree({
      worktree: options.worktree,
      projectDir: options["project-dir"],
      force: options.force
    });
    const out = {
      status: result.ok ? "removed" : result.leftover ? "leftover" : "kept",
      worktree: resolve(expandHome(options.worktree)),
      unlinked: result.unlinked.slice(0, MAX_NAMED_LINKS),
      unlinked_count: result.unlinked.length,
      error: result.error
    };
    if (result.ok) return out;
    const err = new SetupError(result.error);
    err.result = out;
    throw err;
  }
  return setupWorktree(
    {
      worktree: options.worktree,
      projectDir: options["project-dir"],
      runDir: options["run-dir"],
      configRef: options["config-ref"],
      force: options.force
    },
    env
  );
}

const KNOWN_ERRORS = new Set(["SetupError", "ConfigError"]);

async function main() {
  const print = (output) =>
    process.stdout.write(
      `${typeof output === "string" ? output : JSON.stringify(output, null, 2)}\n`
    );
  try {
    print(await run(process.argv.slice(2)));
  } catch (err) {
    if (err.result) print(err.result);
    const known = KNOWN_ERRORS.has(err.name);
    process.stderr.write(
      `worktree-setup error: ${known ? err.message : (err.stack ?? err)}\n`
    );
    process.exitCode = known ? (err.exitCode ?? 1) : 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
