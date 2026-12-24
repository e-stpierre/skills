// Milestone state of the orchestrated track (`<run-dir>/state.json`).
//
// Keeps the milestone loop deterministic: which milestone (or parallel batch)
// runs next, how many attempts it had, which commit it produced, and which
// model its builder and verifier use. The esp-ship main session calls
// `ship.mjs milestone <cmd>` between builder and verifier spawns, so no
// SKILL.md writes state.json by hand.
//
// state.json belongs to esp-ship (see references/run-directory.md).
// Its `milestones.<id>.status` values are read by plan.mjs (`completedFromState`)
// and by esp-plan --amend, so `done` must keep its meaning.

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expandHome } from "../../config.mjs";
import { withLock } from "../lock.mjs";
import { readOpenFailures, syncOpenFailures } from "../open-failures.mjs";
import { worktreesRootOf } from "../roots.mjs";
import { filesOverlap, planBatches, readPlan, wholeRepo } from "../../plan.mjs";
import { appendDecision, latestPlan, now } from "../../runs.mjs";
import { gatesForOptions } from "./gates.mjs";
import {
  agentUsage,
  builderRunUsage,
  cleanProbes,
  learnedCost,
  runBudgets,
  setAgentUsage,
  writeRunBudgets
} from "./budget.mjs";
import { measuredContext } from "./transcript.mjs";
import {
  configOf,
  freezeConfig,
  MODEL_TIERS,
  modelOption,
  parseJsonOption,
  readJson,
  runDirOf,
  SHA,
  ShipError,
  shipSettings,
  statePath as shipStatePath,
  stringOption,
  writeJson
} from "./state.mjs";

export const STATE_FORMAT = 1;
export const MILESTONE_STATUSES = [
  "pending",
  "in-progress",
  "partial",
  "failed",
  "done",
  "halted"
];

const statePath = (dir) => join(dir, "state.json");

export function readMilestoneState(dir) {
  const path = statePath(dir);
  if (!existsSync(path))
    throw new ShipError(
      `No state.json in ${dir}: run "ship.mjs milestone init" first`
    );
  const state = readJson(path);
  const errors = checkMilestoneState(state);
  if (errors.length > 0)
    throw new ShipError(`Invalid ${path}:\n  ${errors.join("\n  ")}`);
  return state;
}

/** Structural check of a state object; returns a list of error strings. */
export function checkMilestoneState(state) {
  const errors = [];
  if (state?.state_format !== STATE_FORMAT)
    errors.push(`state_format: expected ${STATE_FORMAT}`);
  if (!Array.isArray(state?.order))
    errors.push("order: expected an array of milestone IDs");
  if (typeof state?.milestones !== "object" || state.milestones === null) {
    errors.push("milestones: expected an object");
    return errors;
  }
  for (const id of state.order ?? [])
    if (!state.milestones[id])
      errors.push(`order: ${id} has no milestones entry`);
  for (const [id, m] of Object.entries(state.milestones)) {
    if (!MILESTONE_STATUSES.includes(m?.status))
      errors.push(
        `milestones.${id}.status: expected one of ${MILESTONE_STATUSES.join(", ")}`
      );
    if (!Number.isInteger(m?.attempts) || m.attempts < 0)
      errors.push(`milestones.${id}.attempts: expected an integer >= 0`);
    if (m?.status === "done" && !SHA.test(m.commit ?? ""))
      errors.push(`milestones.${id}.commit: required when done`);
  }
  return errors;
}

/** Read-modify-write state.json under its lock. */
export function updateMilestones(dir, fn, env) {
  const path = statePath(dir);
  return withLock(path, () => {
    const state = readMilestoneState(dir);
    const result = fn(state);
    state.updated_at = now(env).toISOString();
    const errors = checkMilestoneState(state);
    if (errors.length > 0)
      throw new ShipError(
        `Refusing to write invalid state:\n  ${errors.join("\n  ")}`
      );
    writeJson(path, state);
    return result ?? state;
  });
}

// ---------------------------------------------------------------------------
// init: create state.json from the plan, or sync it with an amended plan
// ---------------------------------------------------------------------------

function milestoneEntry(m) {
  return {
    title: m.title,
    complexity: m.complexity ?? "medium",
    depends: m.depends ?? [],
    files: m.files ?? [],
    status: "pending",
    attempts: 0,
    base: null,
    commit: null,
    started_at: null,
    ended_at: null,
    last_failure: null
  };
}

export function cmdMilestoneInit(options, env = process.env) {
  const dir = runDirOf(options);
  const planFile = stringOption(options.plan)
    ? resolve(expandHome(String(options.plan)))
    : (latestPlan(dir).path ?? shipPlanPath(dir));
  if (!planFile)
    throw new ShipError(
      `No plan in ${dir}: pass --plan <file> or run esp-plan first`
    );
  const { plan, errors } = readPlan(planFile);
  if (errors.length > 0)
    throw new ShipError(
      `Plan does not lint (${planFile}):\n  ${errors.join("\n  ")}`
    );
  if (plan.milestones.length === 0)
    throw new ShipError(`Plan has no milestones: ${planFile}`);

  // Freeze the config for deterministic resume: the snapshot of state.json
  // wins, then the one of ship.json, else the merged config is written in the
  // run directory once.
  const path = statePath(dir);
  const existing = existsSync(path) ? readMilestoneState(dir) : null;
  const snapshot = freezeConfig(dir, {
    snapshot: existing?.config_snapshot ?? shipSnapshot(dir),
    projectDir: stringOption(options["project-dir"]) ?? undefined
  });
  const config = configOf(snapshot);
  const settings = shipSettings(config);
  const root = worktreesRootOf(
    config,
    shipJson(dir)?.repo_dir ??
      stringOption(options["project-dir"]) ??
      process.cwd()
  );

  return withLock(path, () => {
    const at = now(env).toISOString();
    const current = existsSync(path) ? readMilestoneState(dir) : null;
    const state = current ?? {
      state_format: STATE_FORMAT,
      workflow: "esp-ship",
      created_at: at,
      base: options.base ?? null,
      order: [],
      milestones: {}
    };
    const ids = new Set(plan.milestones.map((m) => m.id));
    const changes = { added: [], removed: [], kept: [] };
    for (const [id, m] of Object.entries(state.milestones)) {
      if (ids.has(id)) continue;
      if (m.status === "done")
        throw new ShipError(
          `Completed milestone ${id} is missing from ${planFile}`
        );
      delete state.milestones[id];
      changes.removed.push(id);
    }
    for (const m of plan.milestones) {
      const prev = state.milestones[m.id];
      if (!prev) {
        state.milestones[m.id] = milestoneEntry(m);
        changes.added.push(m.id);
      } else {
        // Refresh plan-owned fields of milestones that are not done yet.
        if (prev.status !== "done")
          Object.assign(prev, {
            title: m.title,
            complexity: m.complexity ?? "medium",
            depends: m.depends,
            files: m.files
          });
        changes.kept.push(m.id);
      }
    }
    // What earlier runs of the repository left failing.
    const repoDir = failuresDirOf(dir, options);
    const imported = readOpenFailures(repoDir, env)
      .filter(
        (f) =>
          !(state.carried_failures ?? []).some((c) => c.command === f.command)
      )
      .map((f) =>
        addCarried(state, {
          command: f.command,
          reason: f.reason ?? "failing check",
          from: `run ${f.run}`,
          at
        })
      );
    const batches = planBatches(plan, {
      maxParallel: settings.max_parallel,
      done: Object.keys(state.milestones).filter(
        (id) => state.milestones[id].status === "done"
      )
    });
    const parallel = parallelDecision({
      mode: settings.parallel,
      batches,
      root,
      rootUsable: worktreeRootUsable(root)
    });
    Object.assign(state, {
      plan_path: planFile,
      plan_version: plan.version,
      config_snapshot: snapshot,
      max_retries: settings.max_retries_per_milestone,
      parallel: parallel.enabled,
      parallel_mode: settings.parallel,
      parallel_reason: parallel.reason,
      max_parallel: settings.max_parallel,
      commit_per_milestone: settings.commit_per_milestone,
      order: plan.milestones.map((m) => m.id),
      updated_at: at
    });
    if (options.base && !state.base) state.base = options.base;
    const errs = checkMilestoneState(state);
    if (errs.length > 0)
      throw new ShipError(
        `Refusing to write invalid state:\n  ${errs.join("\n  ")}`
      );
    writeJson(path, state);
    return {
      state_path: path,
      created: !current,
      plan_version: plan.version,
      ...changes,
      ...(imported.length > 0 ? { imported_failures: imported } : {}),
      config_snapshot: snapshot,
      parallel: {
        mode: settings.parallel,
        enabled: parallel.enabled,
        reason: parallel.reason,
        max_parallel: settings.max_parallel,
        worktrees_root: root,
        batches: batches.summary
      }
    };
  });
}

// ---------------------------------------------------------------------------
// parallel: whether the build runs batches of milestones in worktrees
// ---------------------------------------------------------------------------

export const PARALLEL_MODES = ["auto", "on", "off"];

/**
 * True when `root` is a writable directory, or can be created under its
 * nearest existing ancestor, which must be a writable directory.
 */
export function worktreeRootUsable(root) {
  let dir = resolve(root);
  for (;;) {
    if (existsSync(dir)) {
      try {
        if (!statSync(dir).isDirectory()) return false;
        accessSync(dir, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Resolve `ship.parallel` for a plan (pure). `on` and `off` are taken as
 * they are. `auto` is on only when `planBatches` found a batch of two or
 * more milestones and the worktree root is usable.
 */
export function parallelDecision({ mode = "auto", batches, root, rootUsable }) {
  if (!PARALLEL_MODES.includes(mode))
    throw new ShipError(
      `ship.parallel must be one of ${PARALLEL_MODES.join(", ")}`,
      2
    );
  if (mode !== "auto")
    return { enabled: mode === "on", reason: `ship.parallel is ${mode}` };
  if (!batches?.parallel)
    return {
      enabled: false,
      reason: "auto: no batch of two or more milestones with disjoint files"
    };
  if (!rootUsable)
    return {
      enabled: false,
      reason: `auto: worktrees.root is not usable (${root})`
    };
  return {
    enabled: true,
    reason: `auto: the plan has a batch of ${batches.max_batch} milestones`
  };
}

// ---------------------------------------------------------------------------
// next: the milestone (or parallel batch) to run now
// ---------------------------------------------------------------------------

// filesOverlap lives in plan.mjs (plan batches and lint share it).
export { filesOverlap };

/**
 * Decide what runs next. Returns `{ action, milestone, batch, attempt, amend, ... }`:
 * - `run`: start `milestone` (attempt 1) or the whole `batch` (parallel: at
 *   most `state.max_parallel` runnable milestones with disjoint files; one
 *   without files, or covering the whole repository, always runs alone)
 * - `retry`: run `milestone` again; `amend` is the commit to amend, if any
 * - `halt`: `milestone` exhausted its retries or is halted
 * - `done`: every milestone is done
 * - `blocked`: nothing is runnable (a dependency is missing from the plan)
 * `replies` holds the reply each in-progress builder recorded, by milestone:
 * a `retry` of an attempt that was killed (`interrupted`) or that its builder
 * handed over at its context limit (`partial`) keeps its number.
 */
export function nextStep(state, { parallel = false, replies = {} } = {}) {
  const ms = state.milestones;
  const order = state.order;
  const remaining = order.filter((id) => ms[id].status !== "done");
  const base = {
    remaining,
    done: order.filter((id) => ms[id].status === "done")
  };
  const halted = order.find((id) => ms[id].status === "halted");
  if (halted)
    return {
      ...base,
      action: "halt",
      milestone: halted,
      reason: ms[halted].last_failure ?? "milestone halted"
    };
  if (remaining.length === 0)
    return { ...base, action: "done", milestone: null, batch: [] };

  const current = order.find((id) =>
    ["in-progress", "partial", "failed"].includes(ms[id].status)
  );
  if (current) {
    const m = ms[current];
    const free = freeStart(m, replies[current]);
    if (!free && m.attempts >= attemptsAllowed(state, m))
      return {
        ...base,
        action: "halt",
        milestone: current,
        reason: `gates still failing after ${m.attempts} attempts (max_retries_per_milestone: ${state.max_retries})`
      };
    return {
      ...base,
      action: "retry",
      milestone: current,
      batch: [current],
      attempt: free ? m.attempts : m.attempts + 1,
      ...(free ? { [free]: true } : {}),
      amend: m.commit ?? null,
      last_failure: m.last_failure,
      failures: m.last_failures ?? [],
      progress: m.progress ?? []
    };
  }

  const runnable = remaining.filter(
    (id) =>
      ms[id].status === "pending" &&
      ms[id].depends.every((d) => ms[d]?.status === "done")
  );
  if (runnable.length === 0)
    return {
      ...base,
      action: "blocked",
      milestone: null,
      batch: [],
      reason: "no milestone has all its dependencies done"
    };

  const batch = [runnable[0]];
  const alone = (id) => ms[id].files.length === 0 || wholeRepo(ms[id].files);
  const cap = Math.max(1, state.max_parallel ?? Infinity);
  if (parallel && !alone(batch[0])) {
    for (const id of runnable.slice(1)) {
      if (batch.length >= cap) break;
      if (alone(id)) continue;
      if (batch.some((b) => filesOverlap(ms[b].files, ms[id].files))) continue;
      batch.push(id);
    }
  }
  return {
    ...base,
    action: "run",
    milestone: batch[0],
    batch,
    attempt: 1,
    amend: null
  };
}

/**
 * Whether next returns parallel batches: --parallel, else the --parallel of
 * esp-ship recorded in ship.json, else the resolved ship.parallel.
 */
function parallelOf(dir, state, options) {
  if (options.parallel !== undefined) return options.parallel === true;
  return shipJson(dir)?.flags?.parallel === true || state.parallel === true;
}

export function cmdMilestoneNext(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readMilestoneState(dir);
  const step = nextStep(state, {
    parallel: parallelOf(dir, state, options),
    replies: buildReplies(shipJson(dir), state)
  });
  const carried = openCarried(state);
  if (carried.length > 0) step.carried_failures = carried;
  // A task of a batch that was interrupted or failed goes on in its worktree.
  const task = taskWorktreeOf(state, step.milestone);
  if (step.action === "retry" && task) step.worktree = task;
  // One that landed through a conflict is more than one commit.
  const expected = state.milestones[step.milestone]?.expected_commits;
  if (step.action === "retry" && expected) step.expected_commits = expected;
  return step;
}

/** The recorded worktree of a task that has not landed (task-branches.mjs). */
const taskWorktreeOf = (state, id) =>
  (state.task_worktrees ?? []).find(
    (e) => e.milestone === id && e.stage !== "landed"
  ) ?? null;

/** The checkout whose repository keeps the open failures of a run. */
const failuresDirOf = (dir, options) =>
  shipJson(dir)?.repo_dir ??
  shipJson(dir)?.project_dir ??
  stringOption(options["project-dir"]) ??
  process.cwd();

const openCarried = (state) =>
  (state.carried_failures ?? []).filter((c) => c.status === "open");

// ---------------------------------------------------------------------------
// start / finish: one attempt of one milestone
// ---------------------------------------------------------------------------

/**
 * Attempts milestone `m` may use: the first one, the configured retries, and
 * the attempts a resume granted (`extra_attempts`).
 */
export function attemptsAllowed(state, m) {
  return 1 + state.max_retries + (m.extra_attempts ?? 0);
}

/** Killed attempts of a milestone that start again without using an attempt. */
export const FREE_RESTARTS = 3;

/**
 * Whether the attempt of `m` was killed, so starting it again is free: it was
 * never finished (no verifier result), and its builder reported no failure
 * (`reply`, its `build-<id>` step, is absent or done). A session limit, a
 * reboot or a closed terminal says nothing about the work. After
 * FREE_RESTARTS, a killed attempt counts: the milestone itself may be the
 * cause.
 */
export const freeRestart = (m, reply = null) =>
  m.status === "in-progress" &&
  m.attempts > 0 &&
  (!reply || ["done", "partial"].includes(reply.status)) &&
  (m.interruptions ?? 0) < FREE_RESTARTS;

/** Hand-overs of a milestone that continue it without using an attempt. */
export const FREE_HANDOFFS = 5;

/**
 * Why starting `m` uses no attempt: `interrupted` (see freeRestart),
 * `partial` (its builder reached its context limit and handed it over, at most
 * FREE_HANDOFFS times: past them, the milestone does not converge), or null.
 */
const freeStart = (m, reply) =>
  freeRestart(m, reply)
    ? "interrupted"
    : m.status === "partial" && (m.handoffs ?? 0) < FREE_HANDOFFS
      ? "partial"
      : null;

/** The current reply of each in-progress milestone, by ID. */
const buildReplies = (ship, state) =>
  Object.fromEntries(
    Object.entries(state.milestones)
      .filter(([, m]) => m.status === "in-progress")
      .map(([id, m]) => [id, buildReply(ship, id, m)])
  );

/**
 * On a resume, give the milestone that blocked the build one more attempt: a
 * halted milestone, or a failed one with no attempt left, becomes `failed`
 * with one attempt left, so `next` retries it with its last failures.
 * Returns the milestones changed, `[]` when none was blocked or the run has
 * no state.json (inline track, or a build that never started).
 */
export function grantRetry(dir, env = process.env) {
  if (!existsSync(statePath(dir))) return [];
  return updateMilestones(
    dir,
    (state) => {
      const granted = [];
      for (const id of state.order) {
        const m = state.milestones[id];
        const exhausted =
          m.status === "failed" && m.attempts >= attemptsAllowed(state, m);
        if (m.status !== "halted" && !exhausted) continue;
        const from = m.status;
        m.status = "failed";
        m.extra_attempts = Math.max(
          m.extra_attempts ?? 0,
          m.attempts + 1 - (1 + state.max_retries)
        );
        granted.push({ milestone: id, from, attempt: m.attempts + 1 });
      }
      return granted;
    },
    env
  );
}

function milestoneOf(state, id) {
  if (!id) throw new ShipError("A milestone ID is required", 2);
  const m = state.milestones[id];
  if (!m) throw new ShipError(`Unknown milestone: ${id}`, 2);
  return m;
}

/** Throws when attempt `id` cannot start: done, halted, or out of attempts. */
function assertStartable(state, id, ship) {
  const m = milestoneOf(state, id);
  if (m.status === "done" || m.status === "halted")
    throw new ShipError(`${id} is ${m.status}; it cannot start again`);
  if (
    !freeStart(m, buildReply(ship, id, m)) &&
    m.attempts >= attemptsAllowed(state, m)
  )
    throw new ShipError(`${id} has no attempts left (${m.attempts})`);
  return m;
}

export function cmdStart(id, options, env = process.env) {
  const dir = runDirOf(options);
  const ship = shipJson(dir);
  // Check before touching the tree: a refused start deletes nothing.
  const before = readMilestoneState(dir);
  assertStartable(before, id, ship);
  // Probes (zz-*) a killed builder left behind never reach the next commit.
  const task = taskWorktreeOf(before, id);
  if (task && !existsSync(task.path))
    throw new ShipError(
      `${task.path} is missing: run "milestone worktree ${id}" first, which creates it again from ${task.branch}`
    );
  const cwd =
    stringOption(options["project-dir"]) ??
    task?.path ??
    ship?.worktree ??
    ship?.project_dir ??
    null;
  const probes = cwd ? cleanProbes(cwd) : { removed: [], untracked: [] };
  if (probes.removed.length > 0)
    appendDecision(
      dir,
      {
        phase: "build",
        source: "policy",
        risk: "low",
        decision: `Remove ${probes.removed.length} probe file(s) before ${id}`,
        rationale:
          "Untracked zz-* files are builder probes left by an interrupted attempt",
        files: probes.removed,
        refs: [id]
      },
      env
    );
  const entry = updateMilestones(
    dir,
    (state) => {
      const m = assertStartable(state, id, ship);
      const free = freeStart(m, buildReply(ship, id, m));
      if (m.status === "in-progress")
        m.interruptions = (m.interruptions ?? 0) + 1;
      // The next builder of a handed over milestone is always a fresh one.
      if (m.status === "partial") {
        m.handoffs = (m.handoffs ?? 0) + 1;
        m.handed_over = true;
      } else if (m.status !== "in-progress") delete m.handed_over;
      m.status = "in-progress";
      if (!free) m.attempts += 1;
      m.started_at = now(env).toISOString();
      m.ended_at = null;
      // A retry with no commit to amend starts from the new HEAD (for example
      // after another task of its batch landed), so its base moves with it.
      if (m.base === null || (m.commit === null && options.base))
        m.base = options.base ?? m.base;
      return {
        milestone: id,
        attempt: m.attempts,
        ...(free ? { [free]: true } : {}),
        base: m.base,
        amend: m.commit,
        ...(m.expected_commits ? { expected_commits: m.expected_commits } : {})
      };
    },
    env
  );
  if (entry.interrupted)
    appendDecision(
      dir,
      {
        phase: "build",
        source: "policy",
        risk: "low",
        decision: `Start attempt ${entry.attempt} of ${id} again`,
        rationale:
          "The attempt was killed: no verifier result and no failure from its builder, so it uses no attempt",
        refs: [id]
      },
      env
    );
  const out = { ...entry, removed_probes: probes.removed };
  // Other untracked files: an interrupted attempt's work, or the user's.
  if (probes.untracked.length > 0)
    out.untracked = probes.untracked.slice(0, 50);
  return out;
}

/** --failures <json>: the verifier's failures, a list of objects or strings. */
function failuresOption(raw) {
  if (raw === undefined || raw === null || raw === true) return null;
  const value = parseJsonOption(raw, "failures");
  const list = Array.isArray(value) ? value : [value];
  if (
    !list.every(
      (f) =>
        (typeof f === "string" && f.trim() !== "") ||
        (f && typeof f === "object" && !Array.isArray(f))
    )
  )
    throw new ShipError(
      "--failures must be a JSON list of objects or strings",
      2
    );
  return list;
}

export function cmdFinish(id, options, env = process.env) {
  const dir = runDirOf(options);
  const status = options.status;
  if (!["done", "partial", "failed", "halted"].includes(status))
    throw new ShipError("--status must be done, partial, failed or halted", 2);
  const commit =
    options.commit && options.commit !== true ? String(options.commit) : null;
  if (commit && !SHA.test(commit))
    throw new ShipError(`--commit must be a commit SHA, got ${commit}`, 2);
  const failures = failuresOption(options.failures);
  const ship = shipJson(dir);
  const verifierId = stringOption(options["verifier-agent-id"]);
  const verifier = verifierId
    ? agentUsage(verifierId, {
        projectDir: stringOption(options["project-dir"]) ?? ship?.project_dir,
        env
      })
    : null;
  // Failing checks the builder found outside its scope (discovered items of
  // type failing-check with a command) are carried to later milestones.
  const found = (
    (ship?.steps ?? []).find((r) => r.name === `build-${id}`)
      ?.discovered_items ?? []
  ).filter((d) => d?.type === "failing-check" && typeof d.command === "string");
  const entry = updateMilestones(
    dir,
    (state) => {
      const m = milestoneOf(state, id);
      if (verifier) setAgentUsage(m, "verifier", verifier);
      for (const d of found)
        addCarried(state, {
          command: d.command,
          reason: d.title ?? d.evidence ?? "failing check",
          from: id,
          at: now(env).toISOString()
        });
      // A failed milestone can be marked halted (retries exhausted) without a new attempt.
      const haltFailed = status === "halted" && m.status === "failed";
      if (m.status !== "in-progress" && !haltFailed)
        throw new ShipError(
          `${id} is ${m.status}, not in-progress: run "start ${id}" first`
        );
      if (status === "done" && !commit && !m.commit)
        throw new ShipError("--commit <sha> is required with --status done", 2);
      if (commit) m.commit = commit;
      m.status = status;
      m.ended_at = now(env).toISOString();
      m.last_failure =
        status === "done"
          ? null
          : options.reason && options.reason !== true
            ? String(options.reason)
            : (m.last_failure ?? status);
      // The verifier's failures reach the builder of the retry (milestone next).
      if (status === "done") delete m.last_failures;
      else if (failures) m.last_failures = failures;
      return {
        milestone: id,
        status,
        attempt: m.attempts,
        commit: m.commit,
        attempts_left: Math.max(0, attemptsAllowed(state, m) - m.attempts),
        carried_failures: openCarried(state)
      };
    },
    env
  );
  if (verifier) writeRunBudgets(dir, runBudgets(readMilestoneState(dir)), env);
  return entry;
}

// ---------------------------------------------------------------------------
// carry: failing checks outside a milestone's scope, re-run after each one
// ---------------------------------------------------------------------------

/** Add an open carried failure unless the same command is already open; returns it. */
function addCarried(state, { command, reason, from = null, at }) {
  const list = (state.carried_failures ??= []);
  const open = list.find((c) => c.status === "open" && c.command === command);
  if (open) return open;
  const entry = {
    id: `C${list.length + 1}`,
    command,
    reason,
    from,
    status: "open",
    added_at: at,
    resolved_at: null
  };
  list.push(entry);
  return entry;
}

/**
 * `milestone carry`: --command <cmd> --reason <text> [--milestone <id>] adds a
 * failing check; --clear <C<n>> marks it resolved (its command passed);
 * neither lists them.
 */
export function cmdCarry(options, env = process.env) {
  const dir = runDirOf(options);
  const command = stringOption(options.command);
  const clear = stringOption(options.clear);
  if (command && clear)
    throw new ShipError("carry takes --command or --clear, not both", 2);
  if (!command && !clear) {
    const state = readMilestoneState(dir);
    return {
      open: openCarried(state),
      resolved: (state.carried_failures ?? []).filter(
        (c) => c.status !== "open"
      )
    };
  }
  const out = updateMilestones(
    dir,
    (state) => {
      const at = now(env).toISOString();
      if (command) {
        const reason = stringOption(options.reason);
        if (!reason) throw new ShipError("carry --command needs --reason", 2);
        const entry = addCarried(state, {
          command,
          reason,
          from: stringOption(options.milestone),
          at
        });
        return { action: "added", entry, open: openCarried(state) };
      }
      const entry = (state.carried_failures ?? []).find((c) => c.id === clear);
      if (!entry) throw new ShipError(`Unknown carried failure: ${clear}`, 2);
      entry.status = "resolved";
      entry.resolved_at = at;
      return { action: "cleared", entry, open: openCarried(state) };
    },
    env
  );
  if (clear)
    syncOpenFailures(
      failuresDirOf(dir, options),
      { resolved: [out.entry.command], at: now(env).toISOString() },
      env
    );
  return out;
}

// ---------------------------------------------------------------------------
// progress: one short line per task, read by the builder of a retry
// ---------------------------------------------------------------------------

export const PROGRESS_MAX_LENGTH = 200;
const PROGRESS_KEEP = 30;

/** `milestone progress <id> --text <line>`: what is done and what is next. */
export function cmdProgress(id, options, env = process.env) {
  const dir = runDirOf(options);
  const text = String(stringOption(options.text) ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) throw new ShipError("progress needs --text <line>", 2);
  if (text.length > PROGRESS_MAX_LENGTH)
    throw new ShipError(
      `A progress line holds at most ${PROGRESS_MAX_LENGTH} characters (got ${text.length}): keep only what is done and what is next`,
      2
    );
  return updateMilestones(
    dir,
    (state) => {
      const m = milestoneOf(state, id);
      const list = [
        ...(m.progress ?? []),
        { at: now(env).toISOString(), attempt: m.attempts, text }
      ];
      m.progress = list.slice(-PROGRESS_KEEP);
      return { milestone: id, attempt: m.attempts, progress: m.progress };
    },
    env
  );
}

// ---------------------------------------------------------------------------
// models: builder and verifier model for a milestone (model-selection.md)
// ---------------------------------------------------------------------------

function choice(entry) {
  if (!entry?.model) return null;
  return entry.effort
    ? { model: entry.model, effort: entry.effort }
    : { model: entry.model };
}

/**
 * The builder choice of a --model flag. A tier (trivial, low, medium, high) resolves
 * through defaults.models.builder.<tier>, with --effort over the tier's effort;
 * an alias or a harness model name is used as given.
 */
function flagChoice(models, flags) {
  if (!flags.model) return null;
  const effort = flags.effort ? { effort: flags.effort } : {};
  if (MODEL_TIERS.has(flags.model)) {
    const tier = choice(models.builder?.[flags.model]);
    if (!tier)
      throw new ShipError(
        `--model ${flags.model}: the config has no defaults.models.builder.${flags.model} entry`,
        2
      );
    return { ...tier, ...effort };
  }
  return { model: flags.model, ...effort };
}

/**
 * Resolve the builder and verifier models. Precedence:
 * --model flag -> milestone complexity -> config role -> agent frontmatter.
 */
export function resolveModels(config, complexity = "medium", flags = {}) {
  const models = config.defaults?.models ?? {};
  const fromFlag = flagChoice(models, flags);
  const builder = fromFlag ??
    choice(models.builder?.[complexity]) ??
    choice(models.builder?.medium) ?? { model: "opus", source: "frontmatter" };
  const verifier = choice(models.verifier) ?? {
    model: "sonnet",
    source: "frontmatter"
  };
  return { builder, verifier };
}

/**
 * The pinned builder model: --model, else the --model of esp-ship recorded in
 * ship.json (builder_model), else null (the complexity decides).
 */
function pinnedModel(dir, options) {
  const model = stringOption(options.model) ?? shipJson(dir)?.builder_model;
  if (!model) return null;
  return modelOption(model);
}

export function cmdModels(id, options) {
  const dir = runDirOf(options);
  const state = readMilestoneState(dir);
  const m = milestoneOf(state, id);
  const model = pinnedModel(dir, options);
  const config = configOf(state.config_snapshot);
  return {
    milestone: id,
    complexity: m.complexity,
    ...resolveModels(config, m.complexity, { model, effort: options.effort })
  };
}

// ---------------------------------------------------------------------------
// reuse: continue the last builder with the next milestone, or spawn a fresh one
// ---------------------------------------------------------------------------

export const REUSE_DEFAULTS = {
  limit_tokens: 300000,
  cost: { trivial: 50000, low: 90000, medium: 170000, high: 250000 }
};

const reuseSettings = (config) => {
  const reuse = config.ship?.reuse ?? {};
  return {
    limit: reuse.limit_tokens ?? REUSE_DEFAULTS.limit_tokens,
    cost: { ...REUSE_DEFAULTS.cost, ...(reuse.cost ?? {}) }
  };
};

const costOf = (cost, complexity) =>
  cost[complexity] ?? cost.medium ?? REUSE_DEFAULTS.cost.medium;

const modelLabel = (m) => (m.effort ? `${m.model}:${m.effort}` : m.model);
const sameModel = (a, b) =>
  a.model === b.model && (a.effort ?? null) === (b.effort ?? null);

/**
 * Estimated context of a builder: the real usage when a subagent result
 * reported it, else the sum of the complexity costs of the work it ran.
 */
export function builderUsed(builder, cost) {
  const runs = builder?.runs ?? [];
  if (Number.isInteger(builder?.tokens)) {
    // Runs continued after the last reported usage add their estimate.
    const after = runs.slice(builder.tokens_runs ?? runs.length);
    return after.reduce(
      (sum, r) => sum + costOf(cost, r.complexity),
      builder.tokens
    );
  }
  return runs.reduce((sum, r) => sum + costOf(cost, r.complexity), 0);
}

function builderModel(dir, state, m, options) {
  const model = pinnedModel(dir, options);
  const { builder } = resolveModels(
    configOf(state.config_snapshot),
    m.complexity,
    { model, effort: stringOption(options.effort) }
  );
  return builder.effort
    ? { model: builder.model, effort: builder.effort }
    : { model: builder.model };
}

/**
 * Decide whether the last builder continues with milestone `id` (pure).
 * Reuse only when every rule holds, in this order: a builder ran in the
 * main tree, `id` does not run in a parallel batch, this
 * session still holds the builder's agent ID, `id` is a retry of that builder
 * or depends on / shares files with a milestone it ran, the builder model and
 * effort of `id` equal the builder's, and `used + cost(id) <= limit`.
 * `measured` is the builder's context read from its transcript: it replaces
 * the reported or estimated usage when given. `learned` is the median context
 * growth this run measured for the milestone's complexity: it raises the
 * configured cost when the real milestones cost more.
 */
export function reuseDecision({
  state,
  id,
  model,
  agentId = null,
  batch = [],
  limit = REUSE_DEFAULTS.limit_tokens,
  cost = REUSE_DEFAULTS.cost,
  measured = null,
  learned = null
}) {
  const ms = state.milestones;
  const m = ms[id];
  const builder = state.builder ?? null;
  const useMeasured = Boolean(builder) && Number.isInteger(measured);
  const used = useMeasured
    ? measured
    : builder
      ? builderUsed(builder, cost)
      : 0;
  const usedSource = useMeasured
    ? "transcript"
    : Number.isInteger(builder?.tokens) &&
        (builder.tokens_runs ?? builder.runs.length) >= builder.runs.length
      ? "reported"
      : builder
        ? "estimate"
        : "none";
  const configured = costOf(cost, m.complexity);
  const useLearned = Number.isInteger(learned) && learned > configured;
  const next = useLearned ? learned : configured;
  const facts = {
    milestone: id,
    model,
    used,
    used_source: usedSource,
    cost: next,
    cost_source: useLearned ? "run" : "config",
    limit,
    builder_agent_id: builder?.agent_id ?? null
  };
  const fresh = (reason) => ({
    ...facts,
    decision: "fresh",
    agent_id: null,
    reason
  });
  if (!builder) return fresh("no builder ran before this milestone");
  if (builder.worktree)
    return fresh("the last builder ran in a worktree of a parallel batch");
  if (batch.length > 1 && batch.includes(id))
    return fresh(`${id} runs in the parallel batch ${batch.join(" + ")}`);
  if (!agentId)
    return fresh(
      "this session holds no builder agent ID (resumed run or lost ID)"
    );
  if (agentId !== builder.agent_id)
    return fresh(
      `agent ${agentId} is not the last builder (${builder.agent_id})`
    );
  const ran = [...new Set(builder.runs.map((r) => r.milestone))];
  const last = builder.runs.at(-1)?.milestone;
  let relevance = null;
  if (last === id && ["in-progress", "failed"].includes(m.status))
    relevance = `retry of ${id}`;
  else {
    const dep = ran.find((r) => m.depends.includes(r));
    const shared = ran.find((r) => filesOverlap(ms[r]?.files ?? [], m.files));
    if (dep) relevance = `${id} depends on ${dep}`;
    else if (shared) relevance = `${id} shares files with ${shared}`;
  }
  if (last === id && m.handed_over)
    return fresh(`the last builder of ${id} reached its context limit`);
  if (!relevance)
    return fresh(
      `${id} neither depends on nor shares files with ${ran.join(", ")}`
    );
  const current = { model: builder.model, effort: builder.effort };
  if (!sameModel(model, current))
    return fresh(
      `model mismatch: ${id} needs ${modelLabel(model)}, the builder runs ${modelLabel(current)}`
    );
  if (used + next > limit)
    return fresh(
      `context budget: ${used} used + ${next} for ${id} > ${limit} limit_tokens`
    );
  return {
    ...facts,
    decision: "reuse",
    agent_id: builder.agent_id,
    reason: `${relevance}; ${used} used + ${next} <= ${limit}`
  };
}

export function cmdReuse(id, options, env = process.env) {
  const dir = runDirOf(options);
  const state = readMilestoneState(dir);
  const m = milestoneOf(state, id);
  if (m.status === "done" || m.status === "halted")
    throw new ShipError(`${id} is ${m.status}; nothing to build`, 2);
  const { limit, cost } = reuseSettings(configOf(state.config_snapshot));
  const next = nextStep(state, {
    parallel: parallelOf(dir, state, options),
    replies: buildReplies(shipJson(dir), state)
  });
  const agentId = stringOption(options["agent-id"]);
  // The transcript gives the exact context of the builder this session holds.
  const measured =
    agentId && agentId === state.builder?.agent_id
      ? measuredContext(agentId, {
          projectDir:
            stringOption(options["project-dir"]) ??
            shipJson(dir)?.project_dir ??
            process.cwd(),
          env
        })
      : null;
  const gate = reuseDecision({
    state,
    id,
    model: builderModel(dir, state, m, options),
    agentId,
    measured: measured?.tokens ?? null,
    learned: learnedCost(state, m.complexity ?? "medium"),
    batch: ["run", "retry"].includes(next.action) ? next.batch : [],
    limit,
    cost
  });
  const decision = appendDecision(
    dir,
    {
      phase: "build",
      source: "policy",
      risk: "low",
      decision:
        gate.decision === "reuse"
          ? `Continue the builder with ${id}`
          : `Spawn a fresh builder for ${id}`,
      rationale: gate.reason,
      refs: [id],
      "x-esp-builder-reuse": {
        agent_id: gate.agent_id ?? gate.builder_agent_id,
        model: modelLabel(gate.model),
        used: gate.used,
        used_source: gate.used_source,
        cost: gate.cost,
        cost_source: gate.cost_source,
        limit: gate.limit
      }
    },
    env
  );
  const result = { ...gate, decision_id: decision.id };
  updateMilestones(
    dir,
    (s) => {
      s.milestones[id].reuse = {
        decision: gate.decision,
        reason: gate.reason,
        decision_id: decision.id
      };
    },
    env
  );
  return result;
}

/**
 * The reply the builder of the current attempt of `id` recorded (its
 * `build-<id>` step), or null: a step older than the attempt is the one of an
 * earlier builder.
 */
function buildReply(ship, id, m) {
  const step = (ship?.steps ?? []).find((r) => r.name === `build-${id}`);
  if (!step) return null;
  return Date.parse(step.at ?? "") < Date.parse(m.started_at ?? "")
    ? null
    : step;
}

/**
 * Record the builder agent that ran (an attempt of) milestone `id`: the same
 * agent ID as the last builder continues it, any other starts a new one.
 * `--tokens` is the usage the subagent result reported, which replaces the
 * estimate. `--worktree` marks a builder of a parallel batch: it never
 * continues. In an esp-ship run, a builder with no recorded reply is refused:
 * it still works, and its transcript would give the usage of its first calls.
 */
export function cmdAgent(id, options, env = process.env) {
  const dir = runDirOf(options);
  const agentId = stringOption(options["agent-id"]);
  if (!agentId) throw new ShipError("--agent-id <id> is required", 2);
  let tokens = null;
  if (options.tokens !== undefined) {
    tokens = Number(options.tokens);
    if (!Number.isInteger(tokens) || tokens < 0)
      throw new ShipError("--tokens must be an integer >= 0", 2);
  }
  const worktree = options.worktree === true;
  const ship = shipJson(dir);
  if (ship && !buildReply(ship, id, milestoneOf(readMilestoneState(dir), id)))
    throw new ShipError(
      `${id} has no build-${id} step for its current attempt: run "milestone agent" after the builder returns, never when it is spawned. When it returned without recording its reply, record it first with "ship.mjs record build-${id}"`
    );
  // The builder has returned: its transcript holds the context it used.
  const usage = agentUsage(agentId, {
    projectDir: stringOption(options["project-dir"]) ?? ship?.project_dir,
    env
  });
  const result = updateMilestones(
    dir,
    (state) => {
      const m = milestoneOf(state, id);
      const model = builderModel(dir, state, m, options);
      const { cost } = reuseSettings(configOf(state.config_snapshot));
      const prev = state.builder ?? null;
      const continued =
        !worktree && !prev?.worktree && prev?.agent_id === agentId;
      const builder = continued
        ? prev
        : {
            agent_id: agentId,
            ...model,
            worktree,
            runs: [],
            tokens: null
          };
      const run = builderRunUsage(usage, {
        continued,
        previousEnd: builder.runs.at(-1)?.end_context,
        previousTotals: builder.runs.at(-1)?.totals,
        complexity: m.complexity ?? "medium"
      });
      builder.runs.push({
        milestone: id,
        attempt: m.attempts,
        complexity: m.complexity,
        ...(run
          ? {
              end_context: run.end_context,
              growth: run.growth,
              totals: run.totals
            }
          : {})
      });
      if (run) setAgentUsage(m, "builder", run);
      if (tokens !== null) {
        builder.tokens = tokens;
        builder.tokens_runs = builder.runs.length;
      }
      state.builder = builder;
      m.builder = {
        agent_id: agentId,
        ...model,
        attempt: m.attempts,
        continued,
        worktree
      };
      return {
        milestone: id,
        agent_id: agentId,
        continued,
        worktree,
        runs: builder.runs.map((r) => r.milestone),
        used: builderUsed(builder, cost),
        tokens_source: Number.isInteger(builder.tokens)
          ? "reported"
          : "estimate",
        usage: run
      };
    },
    env
  );
  if (usage) writeRunBudgets(dir, runBudgets(readMilestoneState(dir)), env);
  return result;
}

/** The plan, the config snapshot and the flags recorded in ship.json, when the run has one. */
function shipJson(dir) {
  const path = shipStatePath(dir);
  return existsSync(path) ? readJson(path) : null;
}
const shipPlanPath = (dir) => shipJson(dir)?.plan_path ?? null;
const shipSnapshot = (dir) => shipJson(dir)?.config_snapshot ?? null;

export function cmdMilestoneGates(options) {
  return gatesForOptions(options);
}
