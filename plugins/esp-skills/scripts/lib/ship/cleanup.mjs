// Local cleanup of a run whose pull request merged: the checkout goes to the
// new base, and the local branch, the task worktree and the task branches of
// the run are removed. A command, not a phase: `next` asks for it once the
// merge is recorded, and it also runs later (a human merge, a merge queue,
// --no-merge). It reads the live pull request and changes nothing before it is
// merged. housekeep.mjs does the git work, under its guards: uncommitted
// changes, unmerged commits and foreign branches always stay.

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  canonical,
  dirtyFiles,
  ghPrView,
  git as tryRun,
  housekeep,
  parseWorktrees
} from "../../housekeep.mjs";
import { now } from "../../runs.mjs";
import { readMilestoneState } from "./milestones.mjs";
import {
  configOf,
  git,
  lines,
  readState,
  runDirOf,
  tryGit,
  updateState,
  WAIT_PHASES
} from "./state.mjs";
import { removeTaskBranch, taskWorktrees } from "./task-branches.mjs";

const step = (name, target, result, detail) => ({
  step: name,
  target,
  result,
  detail
});

/** A directory of the repository that outlives the task worktree. */
const repoOf = (ship) =>
  ship.worktree ? (ship.repo_dir ?? ship.project_dir) : ship.project_dir;

const mergeOf = (state) =>
  (state.steps ?? []).findLast((s) => s.name === "merge") ?? null;

/**
 * Whether `next` asks for the cleanup: merged, and not tried since, or a
 * resume of a run that ended with its pull request open (`cleanup_due`): the
 * cleanup reads whether it merged meanwhile.
 */
export function needsCleanup(state) {
  if (!state.pr || !state.branch) return false;
  if (state.cleanup_due && !state.cleanup) return true;
  const merge = mergeOf(state);
  if (merge?.status !== "merged") return false;
  const { cleanup } = state;
  return (
    !cleanup ||
    (cleanup.status === "pending" &&
      Date.parse(cleanup.at) < Date.parse(merge.at))
  );
}

/**
 * The base of a head that origin/<base> already holds (a merge commit that was
 * fetched): where it met the base just before it landed.
 */
function landedFrom(state, head, cwd) {
  const landing = lines(
    tryGit(
      [
        ...["rev-list", "--first-parent", "--merges", "--reverse"],
        `${head}..refs/remotes/origin/${state.base}`
      ],
      cwd
    )
  ).find((c) => tryGit(["merge-base", "--is-ancestor", head, c], cwd) !== null);
  const met =
    landing && tryGit(["merge-base", `${landing}^1`, head], cwd)?.trim();
  return met && met !== head ? met : state.base_sha;
}

/**
 * What the run changed, read before its branch goes: the outcome is built
 * after the cleanup, when HEAD is the new base. The merge base leaves out the
 * commits a base merge brought into the branch.
 */
function finalFacts(state, headOid) {
  const cwd = state.repo_dir ?? state.project_dir;
  const known = (ref) =>
    ref
      ? (tryGit(
          ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
          cwd
        )?.trim() ?? null)
      : null;
  const head = known(`refs/heads/${state.branch}`) ?? known(headOid);
  if (!head) return { head: headOid ?? null, commits: [], files: [] };
  const shared = tryGit(
    ["merge-base", `refs/remotes/origin/${state.base}`, head],
    cwd
  )?.trim();
  const from =
    shared && shared !== head ? shared : landedFrom(state, head, cwd);
  const commits = lines(
    tryGit(["log", "--format=%H %s", `${from}..${head}`], cwd)
  ).map((line) => {
    const space = line.indexOf(" ");
    return { sha: line.slice(0, space), subject: line.slice(space + 1) };
  });
  return {
    head,
    commits,
    files: lines(tryGit(["diff", "--name-only", `${from}..${head}`], cwd))
  };
}

/**
 * Settle a run whose pull request merged outside it: the pull request phases
 * are over, the stop that waited for the merge is lifted, and the merge is
 * recorded, so the outcome is `merged`.
 */
function settleMerge(s, at) {
  const waiting = { ...s.stop?.unfinished };
  for (const phase of WAIT_PHASES)
    if (
      s.phases.includes(phase) &&
      (waiting[phase] || ["pending", "started"].includes(s.phase_status[phase]))
    )
      s.phase_status[phase] = "done";
  s.stop = null;
  const record = {
    name: "merge",
    status: "merged",
    summary: "The pull request was merged outside the run",
    pr: s.pr,
    outputs: { outcome: "merged", merged: true },
    at
  };
  s.steps = [...(s.steps ?? []).filter((r) => r.name !== "merge"), record];
}

/** The task branches a batch left: removed once their milestone is done. */
function cleanTaskBranches(dir, ship, env) {
  if (!existsSync(join(dir, "state.json"))) return [];
  const state = readMilestoneState(dir);
  return taskWorktrees(state).map((entry) => {
    const status = state.milestones[entry.milestone]?.status;
    if (entry.stage !== "landed" && status !== "done")
      return step(
        "task-branch",
        entry.path,
        "kept",
        `${entry.milestone} is ${status ?? "unknown"}: ${entry.branch} may hold work that did not land`
      );
    const left = removeTaskBranch(dir, ship, entry, env);
    return left
      ? step("task-branch", entry.path, "kept", left)
      : step("task-branch", entry.path, "removed", entry.branch);
  });
}

/**
 * Leave the branch of the run in a linked worktree this run did not create
 * (the harness owns it): detached at the new base, so the base branch stays
 * free for the main checkout.
 */
function detachLinked(ship) {
  const { project_dir: cwd, branch, base } = ship;
  const done = (result, detail) => step("checkout", cwd, result, detail);
  const current = tryRun(cwd, ["branch", "--show-current"]).stdout;
  if (current !== branch)
    return done("skipped", `on ${current || "a detached HEAD"}`);
  if (dirtyFiles(cwd).length > 0)
    return done("kept", `uncommitted changes: it stays on ${branch}`);
  const fetch = tryRun(cwd, ["fetch", "origin", base]);
  if (!fetch.ok) return done("failed", fetch.stderr);
  const sw = tryRun(cwd, ["switch", "--detach", `origin/${base}`]);
  return sw.ok
    ? done("detached", `at origin/${base}`)
    : done("failed", sw.stderr);
}

/** The branch of a child run: its orchestrator tidies the main checkout. */
function deleteOwnBranch(ship, repo, view, keep) {
  const { branch } = ship;
  const done = (result, detail) => step("branch", branch, result, detail);
  if (keep) return done("skipped", keep);
  const tip = tryGit(["rev-parse", `refs/heads/${branch}`], repo)?.trim();
  if (!tip) return done("skipped", "no local branch");
  if (view.headRefName !== branch)
    return done("kept", `pull request head is ${view.headRefName}`);
  if (
    tip !== view.headRefOid &&
    tryGit(["merge-base", "--is-ancestor", tip, view.headRefOid], repo) === null
  )
    return done("kept", `local commits not in ${ship.pr}`);
  const res = tryRun(repo, ["branch", "-D", branch]);
  return res.ok
    ? done("deleted", `${ship.pr} is merged`)
    : done("kept", res.stderr);
}

function tidy(dir, ship, view, env) {
  const config = configOf(ship.config_snapshot);
  const keepWorktrees = config.worktrees?.cleanup === "never";
  const keepBranch =
    config.merge?.delete_branch === false
      ? "merge.delete_branch is false"
      : ship.worktree && keepWorktrees
        ? "worktrees.cleanup is never: it stays with its worktree"
        : null;
  const steps = cleanTaskBranches(dir, ship, env);
  const repo = repoOf(ship);
  const trees = parseWorktrees(git(["worktree", "list", "--porcelain"], repo));
  const main = trees.find((t) => t.main);
  const linked = canonical(main.path) !== canonical(repo);
  if (ship.parent_run) {
    if (ship.worktree || !linked)
      return [
        ...steps,
        step("checkout", repo, "skipped", "the parent run tidies this checkout")
      ];
    steps.push(detachLinked(ship));
    if (steps.at(-1).result !== "kept" && steps.at(-1).result !== "failed")
      steps.push(deleteOwnBranch(ship, ship.project_dir, view, keepBranch));
    return steps;
  }
  if (linked && !ship.worktree) steps.push(detachLinked(ship));
  if (ship.worktree && keepWorktrees)
    steps.push(
      step("worktree", ship.worktree, "skipped", "worktrees.cleanup is never")
    );
  const res = housekeep(
    {
      // A bare main repository has no checkout to bring to the base.
      repoDir: main.bare ? repo : main.path,
      base: ship.base,
      branch: ship.branch,
      pr: ship.pr,
      worktrees: ship.worktree && !keepWorktrees ? [ship.worktree] : [],
      keepOther: true,
      keepBranch
    },
    env
  );
  if (res.reason === "dirty")
    steps.push(
      step(
        "checkout",
        res.repo_dir,
        "kept",
        `${res.files.length} uncommitted change(s), left as they are`
      )
    );
  return [...steps, ...res.steps];
}

/** `ship.mjs cleanup`: tidy the local repository once the pull request merged. */
export function cmdCleanup(options, env = process.env) {
  const dir = runDirOf(options);
  const ship = readState(dir);
  if (ship.cleanup?.status === "done")
    return { ...ship.cleanup, already: true };
  const record = (cleanup) => {
    const out = { ...cleanup, at: now(env).toISOString() };
    updateState(
      dir,
      (s) => {
        s.cleanup = out;
        delete s.cleanup_due;
      },
      env
    );
    return out;
  };
  const pending = (reason) =>
    record({ status: "pending", summary: `Nothing changed: ${reason}` });
  if (ship.halt) return pending(`the run is halted (${ship.halt.key})`);
  if (!ship.pr || !ship.branch || !ship.base)
    return pending("the run has no pull request, branch or base");
  const { view, error } = ghPrView(ship.pr, { cwd: repoOf(ship), env });
  if (error) return pending(error);
  if (view.state !== "MERGED")
    return pending(`${ship.pr} is ${view.state}, not merged`);

  // Saved before anything changes: a second try finds the branch gone.
  const facts = ship.final ?? finalFacts(ship, view.headRefOid);
  const state = updateState(
    dir,
    (s) => {
      s.final = facts;
      if (mergeOf(s)?.status !== "merged")
        settleMerge(s, now(env).toISOString());
    },
    env
  );
  let steps;
  try {
    steps = tidy(dir, state, view, env);
  } catch (err) {
    if (!["HousekeepError", "ShipError"].includes(err.name)) throw err;
    return record({ status: "failed", summary: err.message, steps: [] });
  }
  const has = (...results) => steps.some((s) => results.includes(s.result));
  const status = has("failed")
    ? "failed"
    : has("kept", "diverged")
      ? "partial"
      : "done";
  const what = steps
    .filter((s) => s.result !== "skipped")
    .map((s) => `${s.step} ${s.target}: ${s.result}`);
  return record({
    status,
    summary: what.join("; ") || "nothing to tidy",
    steps
  });
}
