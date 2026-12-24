// Task branches: each milestone of a parallel batch is built on its own
// branch, in its own worktree, then lands on the branch of the run with no
// pull request. This module creates, lands and removes them, and keeps one
// entry per task branch in state.json (`task_worktrees`), so an interrupted
// run continues the work and the cleanup finds what is left:
//
//   { milestone, branch, path, base, stage: building|conflict|landed }
//
// Only a recorded worktree or branch is ever removed. A task branch is merged,
// or cherry-picked when the pull request lands by rebase (integration.mjs).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonical, parseWorktrees } from "../../housekeep.mjs";
import { appendDecision } from "../../runs.mjs";
import { removeWorktree } from "../../worktree-setup.mjs";
import { worktreesRootOf } from "../roots.mjs";
import { fixerModel } from "./gates.mjs";
import { integrationMethod } from "./integration.mjs";
import {
  cmdFinish,
  readMilestoneState,
  updateMilestones
} from "./milestones.mjs";
import {
  configOf,
  git,
  readState,
  runDirOf,
  ShipError,
  tryGit
} from "./state.mjs";
import { runWorktreeSetup } from "./workspace.mjs";

export const taskWorktrees = (state) => state.task_worktrees ?? [];
const entryOf = (state, id) =>
  taskWorktrees(state).find((e) => e.milestone === id && e.stage !== "landed");

/** The working directory of the run: its task worktree, else the project. */
const mainTree = (ship) => ship.worktree ?? ship.project_dir;

/** The main repository: it stays when the task worktree of the run is gone. */
const repoOf = (ship) => ship.repo_dir ?? ship.project_dir;

/** Whether git knows `path` as a worktree, its folder missing or not. */
const registered = (repo, path) =>
  parseWorktrees(git(["worktree", "list", "--porcelain"], repo)).some(
    (w) => canonical(w.path) === canonical(path)
  );

const branchExists = (cwd, branch) =>
  tryGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], cwd) !==
  null;

/**
 * The worktree path of a task. Two runs can have the same directory name (the
 * same unit of two orchestrator runs), so the path also names the directory.
 */
export function taskWorktreePath(root, dir, id) {
  const hash = createHash("sha256").update(resolve(dir)).digest("hex");
  return join(root, `${basename(resolve(dir))}-${hash.slice(0, 8)}-${id}`);
}

function requireMilestone(state, id) {
  if (!id) throw new ShipError("A milestone ID is required", 2);
  const m = state.milestones[id];
  if (!m) throw new ShipError(`Unknown milestone: ${id}`, 2);
  return m;
}

const setEntry = (dir, id, fn, env) =>
  updateMilestones(
    dir,
    (s) => {
      fn(entryOf(s, id), s);
    },
    env
  );

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

/**
 * Remove the worktree and the branch of an entry, and the entry with them.
 * What could not be removed keeps the entry, for the cleanup of the run.
 * Returns null, or the reason something is left.
 */
export function removeTaskBranch(dir, ship, entry, env) {
  const repo = repoOf(ship);
  let left = null;
  // git left the folder behind once: it is no worktree and has no link.
  let leftover = Boolean(entry.leftover);
  if (registered(repo, entry.path)) {
    const res = removeWorktree({
      worktree: entry.path,
      projectDir: repo,
      force: true
    });
    leftover = Boolean(res.leftover);
    if (!res.ok && !leftover) left = `${entry.path}: ${res.error}`;
  } else if (existsSync(entry.path) && !leftover)
    left = `${entry.path} is no worktree of this repository`;
  if (leftover)
    try {
      rmSync(entry.path, { recursive: true, force: true });
      leftover = false;
    } catch (err) {
      left = `${entry.path} could not be deleted: ${err.message}`;
    }
  if ((!left || leftover) && branchExists(repo, entry.branch)) {
    const gone = tryGit(["branch", "-D", entry.branch], repo);
    if (gone === null) left = `branch ${entry.branch} could not be deleted`;
  }
  updateMilestones(
    dir,
    (s) => {
      const same = (e) => e.path === entry.path && e.branch === entry.branch;
      if (left)
        s.task_worktrees = taskWorktrees(s).map((e) =>
          same(e) ? { ...e, stage: "landed", leftover } : e
        );
      else s.task_worktrees = taskWorktrees(s).filter((e) => !same(e));
    },
    env
  );
  return left;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * `milestone worktree <id>`: the worktree of a task, on its own branch from
 * the HEAD of the run's branch, set up like the task worktree. A recorded one
 * is returned as it is, with its work. `--discard` drops it and its branch.
 */
export function cmdTaskWorktree(id, options, env = process.env) {
  const dir = runDirOf(options);
  const ship = readState(dir);
  const state = readMilestoneState(dir);
  const m = requireMilestone(state, id);
  const recorded = entryOf(state, id);
  if (options.discard) {
    if (!recorded) return { action: "none", milestone: id };
    const left = removeTaskBranch(dir, ship, recorded, env);
    updateMilestones(
      dir,
      (s) => {
        // The commit and the progress were those of the dropped branch.
        const task = s.milestones[id];
        if (task.status === "done") return;
        task.commit = null;
        delete task.progress;
      },
      env
    );
    return { action: "discarded", milestone: id, ...(left ? { left } : {}) };
  }
  if (m.status === "done") throw new ShipError(`${id} is done`);
  const setup = (entry) => {
    const res = runWorktreeSetup({
      worktree: entry.path,
      repoDir: ship.repo_dir ?? ship.project_dir,
      dir,
      env
    });
    if (res.status !== "done")
      throw new ShipError(
        `Worktree setup failed for ${id}${res.step ? ` at ${res.step}` : ""}: ${res.error}\nRun "milestone worktree ${id} --discard", then build ${id} alone in ${mainTree(ship)}`
      );
    return res;
  };
  if (recorded && existsSync(recorded.path)) {
    setup(recorded);
    return { action: "use", ...recorded };
  }
  if (!ship.branch) throw new ShipError("The run has no branch recorded yet");
  const cwd = mainTree(ship);
  const branch = recorded?.branch ?? `${ship.branch}-${id}`;
  const path =
    recorded?.path ??
    taskWorktreePath(
      worktreesRootOf(configOf(ship.config_snapshot), repoOf(ship)),
      dir,
      id
    );
  if (!recorded) {
    if (branchExists(cwd, branch))
      throw new ShipError(
        `The branch ${branch} exists and is not of this run: build ${id} alone in ${cwd}`
      );
    if (existsSync(path))
      throw new ShipError(
        `${path} exists and is not of this run: build ${id} alone in ${cwd}`
      );
  }
  const base = recorded?.base ?? git(["rev-parse", "HEAD"], cwd).trim();
  const entry = { milestone: id, branch, path, base, stage: "building" };
  // Recorded first: a crash right after leaves nothing unknown.
  if (!recorded)
    updateMilestones(
      dir,
      (s) => {
        s.task_worktrees = [...taskWorktrees(s), entry];
      },
      env
    );
  mkdirSync(dirname(path), { recursive: true });
  // A missing folder can still be registered, and locked by its setup.
  if (registered(repoOf(ship), path)) {
    const res = removeWorktree({
      worktree: path,
      projectDir: repoOf(ship),
      force: true
    });
    if (!res.ok) throw new ShipError(`${path}: ${res.error}`);
  }
  // The folder is gone but its branch may hold commits: check it out again.
  if (branchExists(cwd, branch)) git(["worktree", "add", path, branch], cwd);
  else git(["worktree", "add", "-b", branch, path, base], cwd);
  setup(entry);
  return { action: "created", ...entry };
}

// ---------------------------------------------------------------------------
// Land
// ---------------------------------------------------------------------------

const trackedChanges = (cwd) =>
  git(["status", "--porcelain", "--untracked-files=no"], cwd).trim();

/** Whether HEAD of `cwd` holds the task branch, merged or cherry-picked. */
function contains(cwd, tip, base, method) {
  if (tryGit(["merge-base", "--is-ancestor", tip, "HEAD"], cwd) !== null)
    return true;
  return (
    method === "rebase" &&
    git(
      [
        "log",
        "--format=%H",
        "--fixed-strings",
        `--grep=cherry picked from commit ${tip}`,
        `${base}..HEAD`
      ],
      cwd
    ).trim() !== ""
  );
}

const mergeTitle = (config, id, title) =>
  config.commit?.style === "conventional"
    ? `chore: merge ${id} ${title}`
    : `Merge ${id} ${title}`;

/**
 * `milestone integrate <id>`: land a verified task branch on the branch of the
 * run, in its working tree, one task at a time. Returns `action`:
 * - `landed`: the milestone is done, its worktree and branch are gone
 * - `fix`: the merge conflicts and was undone. One builder merges the branch
 *   in `cwd` and resolves it, then integrate runs again
 * - `verify`: the conflict is resolved and committed. The milestone is still
 *   in progress, now as a commit of the run's branch: a fresh verifier checks
 *   it, then `milestone finish`, before any other task lands
 */
export function cmdIntegrate(id, options, env = process.env) {
  const dir = runDirOf(options);
  const ship = readState(dir);
  const state = readMilestoneState(dir);
  const m = requireMilestone(state, id);
  const entry = entryOf(state, id);
  if (!entry)
    throw new ShipError(`${id} has no task branch: it was built in place`);
  if (m.status !== "in-progress")
    throw new ShipError(`${id} is ${m.status}, not in-progress`);
  const cwd = mainTree(ship);
  const config = configOf(ship.config_snapshot);
  const current = git(["branch", "--show-current"], cwd).trim();
  if (current !== ship.branch)
    throw new ShipError(
      `${cwd} is on ${current || "a detached HEAD"}, not on ${ship.branch}`
    );
  if (existsSync(entry.path) && trackedChanges(entry.path))
    throw new ShipError(
      `${entry.path} has uncommitted changes: its builder must commit them first`
    );
  const tip = tryGit(["rev-parse", `refs/heads/${entry.branch}`], cwd)?.trim();
  if (!tip || tip === entry.base)
    throw new ShipError(`${entry.branch} holds no commit of ${id}`);
  const { method, reason } = integrationMethod(config, {
    cwd,
    base: ship.base,
    env
  });
  const head = () => git(["rev-parse", "HEAD"], cwd).trim();
  const title = mergeTitle(config, id, m.title);
  const command =
    method === "rebase"
      ? `git cherry-pick -x ${entry.base}..${tip}`
      : `git merge -m "${title.replace(/["\\$`]/g, "")}" ${entry.branch}`;
  const fix = (files) => ({
    action: "fix",
    milestone: id,
    method,
    step: `merge-${id}`,
    cwd,
    branch: entry.branch,
    command,
    commit_title: title,
    files,
    ...fixerModel(config)
  });
  const done = (extra) => {
    const left = removeTaskBranch(dir, ship, entry, env);
    return { ...extra, method, reason, ...(left ? { left } : {}) };
  };

  if (entry.stage === "conflict") {
    if (
      !contains(cwd, tip, entry.base, method) ||
      trackedChanges(cwd) ||
      tryGit(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], cwd) !==
        null
    )
      return fix(entry.files ?? []);
    const commit = head();
    const commits = Number(
      git(["rev-list", "--count", `${entry.onto}..${commit}`], cwd).trim()
    );
    updateMilestones(
      dir,
      (s) => {
        // From here the task is a commit of the run's branch, like one built
        // in place: a failed verifier retries it there.
        Object.assign(s.milestones[id], {
          base: entry.onto,
          commit,
          expected_commits: commits
        });
      },
      env
    );
    return done({
      action: "verify",
      milestone: id,
      base: entry.onto,
      commit,
      expected_commits: commits
    });
  }

  if (!contains(cwd, tip, entry.base, method)) {
    if (trackedChanges(cwd))
      throw new ShipError(
        `${cwd} has uncommitted changes: commit or undo them before ${id} lands`
      );
    const onto = head();
    const [verb, args] =
      method === "rebase"
        ? ["cherry-pick", ["cherry-pick", "-x", `${entry.base}..${tip}`]]
        : ["merge", ["merge", "--quiet", "-m", title, entry.branch]];
    if (tryGit(args, cwd) === null) {
      const files = git(["diff", "--name-only", "--diff-filter=U"], cwd)
        .split(/\r?\n/)
        .filter(Boolean);
      tryGit([verb, "--abort"], cwd);
      if (files.length === 0)
        throw new ShipError(
          `git ${verb} of ${entry.branch} failed with no conflict: run "${command}" in ${cwd} to see why`
        );
      setEntry(
        dir,
        id,
        (e) => Object.assign(e, { stage: "conflict", onto, files }),
        env
      );
      appendDecision(
        dir,
        {
          phase: "build",
          source: "policy",
          risk: "medium",
          decision: `Resolve the conflict of ${id} with the tasks landed before it`,
          rationale: `Both change ${files.join(", ")}. One builder merges ${entry.branch}, and a fresh verifier checks the result`,
          files,
          refs: [id]
        },
        env
      );
      return fix(files);
    }
  }
  const finished = cmdFinish(
    id,
    { ...options, status: "done", commit: head() },
    env
  );
  return done({ action: "landed", ...finished });
}
