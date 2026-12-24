// The shared tail of both tracks: the pull request options, the review wait
// and fix rounds, the halt, and the outcome of the run.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { heldReason } from "../checks.mjs";
import {
  openFailuresPath,
  readOpenFailures,
  syncOpenFailures
} from "../open-failures.mjs";
import { collectRunArtifacts, readStepResults } from "../pr-body.mjs";
import { appendDecision, now } from "../../runs.mjs";
import { reviewLoop } from "./review-loop.mjs";
import {
  ciAttemptsOf,
  commitsSince,
  configOf,
  FINISHED,
  filesSince,
  HALT_KEYS,
  headOf,
  latestNamed,
  projectDirOf,
  readJson,
  readState,
  reopenFixReview,
  repairable,
  runDirOf,
  runJson,
  ShipError,
  skipUnfinished,
  statePath,
  stepsByRound,
  stringOption,
  updateState,
  WAIT_STEP
} from "./state.mjs";

export const OUTCOME_STATUSES = [
  "done",
  "merged",
  "halted",
  "awaiting-human",
  "paused",
  "failed"
];

// ---------------------------------------------------------------------------
// Pull request rounds
// ---------------------------------------------------------------------------

/**
 * Draft handling for the pull request phase: --draft (recorded at init), else
 * pr.draft. The pull request opens as a draft or ready from the start.
 */
export function prOptions(state, config) {
  return { draft: Boolean(state.flags?.draft) || Boolean(config.pr?.draft) };
}

/**
 * Pull request round loop: wait (reviews and checks of the head, step
 * `fix-review-wait`) -> fix-review (one round per call, with --max-rounds <n>)
 * -> wait again while the round pushed commits and rounds are left.
 * `--after wait|fix` reads that step's record.
 */
export function prLoopAction(
  state,
  after,
  result,
  { interactive = state.interactive } = {}
) {
  const { max, done, commits } = state.pr_rounds;
  if (!result)
    return {
      action: after === "wait" ? "wait" : "fix",
      reason: `no ${after} record yet`
    };
  if (after === "wait") {
    const failing = result.outputs?.checks?.failing ?? [];
    const checks = failing.length > 0 ? { failing_checks: failing } : {};
    if (result.status === "done")
      return { action: "fix", round: done + 1, max_rounds: max, ...checks };
    // No fix round starts a CI run that waits for an approval.
    if (result.outputs?.checks?.held?.length > 0)
      return {
        action: "stop",
        status: "awaiting-human",
        reason: heldReason(result.outputs.checks.held)
      };
    if (result.status === "awaiting-human" && interactive === "off")
      return {
        action: "fix",
        round: done + 1,
        max_rounds: max,
        ...checks,
        timed_out: true,
        reason:
          "the wait timed out: fix the comments and the failing checks that arrived"
      };
    return {
      action: "stop",
      status: result.status,
      reason: `the review wait ended ${result.status}`
    };
  }
  const o = result.outputs ?? {};
  const total = Array.isArray(o.commits) ? o.commits.length : 0;
  const pushed = total > commits;
  const rounds = Number.isInteger(o.rounds) ? o.rounds : done + 1;
  const update = { done: rounds, commits: total };
  if (!FINISHED.has(result.status))
    return {
      action: "stop",
      status: result.status,
      update,
      reason: `fix-review ended ${result.status}`
    };
  if ((o.open ?? 0) > 0)
    return {
      action: "stop",
      status: "awaiting-human",
      update,
      reason: `${o.open} review item(s) open`
    };
  // `o.exhausted` is not read: each fixer spawn runs with --max-rounds <round>,
  // so it always reports its own limit as reached. `max` is the run limit.
  if (pushed && rounds < max)
    return { action: "wait", round: rounds + 1, max_rounds: max, update };
  return {
    action: "merge",
    update,
    reason: pushed
      ? `${max} round(s) used`
      : "the round pushed nothing: no re-review needed"
  };
}

/**
 * After the merge step: `done` when it merged, `repair` when a fix round can
 * clear what blocks it (failing checks, unresolved threads, requested changes)
 * and an attempt is left, else `stop`.
 */
export function mergeRepairAction(state, merge, { fixCi = true } = {}) {
  if (!merge) return { action: "merge", reason: "no merge record yet" };
  if (FINISHED.has(merge.status)) return { action: "done" };
  const { max, done } = ciAttemptsOf(state);
  const conditions = repairable(merge, { fixCi });
  if (conditions.length > 0 && done < max)
    return {
      action: "repair",
      round: state.pr_rounds.done + 1,
      attempt: done + 1,
      max_attempts: max,
      conditions,
      failing: merge.outputs.failing ?? []
    };
  const why = merge.blockers?.join("; ") || merge.summary || "not merged";
  return {
    action: "stop",
    status: merge.status,
    reason:
      conditions.length > 0
        ? `merge blocked after ${done} fix attempt(s): ${why}`
        : `merge blocked: ${why}`
  };
}

/**
 * Log one medium-risk policy decision per reviewer the wait marked absent,
 * once per run (a reviewer stays absent across rounds). Returns the names.
 */
export function logAbsentReviewers(dir, result, env = process.env) {
  const outputs = result?.outputs ?? {};
  const reviewers = outputs.reviewers ?? {};
  const names = Object.keys(reviewers).filter(
    (name) => reviewers[name] === "absent"
  );
  if (names.length === 0) return [];
  const minutes = outputs.absent_minutes;
  const logged = new Set(
    collectRunArtifacts(dir)
      .decisions.filter((d) => d.phase === WAIT_STEP)
      .map((d) => d.decision)
  );
  for (const name of names) {
    const decision = `Did not wait for ${name}: no activity after ${minutes ?? "?"} min`;
    if (logged.has(decision)) continue;
    appendDecision(
      dir,
      {
        phase: WAIT_STEP,
        source: "policy",
        risk: "medium",
        decision,
        rationale: `B-Decide: fix-review.wait.absent_minutes: ${name} left no review, comment or reaction on the pull request, so it is likely not enabled in the repository`,
        "x-esp-class": "B-Decide"
      },
      env
    );
    logged.add(decision);
  }
  return names;
}

/** `pr-loop --after merge`: reopen the fix rounds, or record the stop. */
function afterMerge(dir, state, env) {
  const fixCi = configOf(state.config_snapshot)["fix-review"]?.fix_ci ?? true;
  const merge = latestNamed(readStepResults(dir), "merge");
  const out = mergeRepairAction(state, merge, { fixCi });
  if (out.action === "repair" || out.action === "stop")
    updateState(
      dir,
      (s) => {
        if (out.action === "repair") {
          reopenFixReview(s);
          return;
        }
        s.stop = {
          status: out.status,
          reason: out.reason,
          at: now(env).toISOString(),
          unfinished: skipUnfinished(s)
        };
      },
      env
    );
  return out;
}

export function cmdPrLoop(options, env = process.env) {
  const dir = runDirOf(options);
  const after = options.after;
  if (!["wait", "fix", "merge"].includes(after))
    throw new ShipError("--after must be wait, fix or merge", 2);
  const state = readState(dir);
  if (after === "merge") return afterMerge(dir, state, env);
  const result = latestNamed(
    readStepResults(dir),
    after === "wait" ? WAIT_STEP : "fix-review"
  );
  const absent = after === "wait" ? logAbsentReviewers(dir, result, env) : [];
  const out = prLoopAction(state, after, result);
  if (absent.length > 0) out.absent = absent;
  const { counted, ...attempts } = ciAttemptsOf(state);
  const triesCi =
    out.action === "fix" && (counted || out.failing_checks?.length > 0);
  if (out.update || triesCi || out.action === "stop") {
    updateState(
      dir,
      (s) => {
        if (out.update) s.pr_rounds = { ...s.pr_rounds, ...out.update };
        if (triesCi)
          s.ci_attempts = {
            ...attempts,
            done: attempts.done + (counted ? 0 : 1)
          };
        if (out.action === "stop")
          s.stop = {
            status: out.status,
            reason: out.reason,
            at: now(env).toISOString()
          };
      },
      env
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Halt and outcome
// ---------------------------------------------------------------------------

function pick(object, keys) {
  if (!object) return null;
  return Object.fromEntries(
    keys.filter((k) => object[k] !== undefined).map((k) => [k, object[k]])
  );
}

export function baseOutputs(state, dir) {
  const out = {
    request: state.request,
    track: state.track,
    branch: state.branch,
    base: state.base,
    base_sha: state.base_sha,
    pr: state.pr,
    plan_path: state.plan_path,
    worktree: state.worktree,
    workspace: state.workspace ?? null,
    phases: state.phase_status,
    skipped_phases: state.skipped_phases ?? {},
    plan_mode: state.plan_mode ?? "auto",
    review_mode: state.review_mode ?? "auto",
    review_gate: state.review_gate ?? null,
    gate_failures: state.gate_failures,
    state_path: statePath(dir),
    summary_path: join(dir, "summary.md")
  };
  if (state.escalated_from) out.escalated_from = state.escalated_from;
  if (state.track_history?.length > 0) out.track_history = state.track_history;
  return out;
}

/** Halt the task under a halt_on key: log the Halt decision, record the halt and print the state. */
export function cmdHalt(options, env = process.env) {
  const dir = runDirOf(options);
  const key = options.key;
  if (!HALT_KEYS.includes(key))
    throw new ShipError(`--key must be one of ${HALT_KEYS.join(", ")}`, 2);
  if (!stringOption(options.reason))
    throw new ShipError("halt needs --reason <text>", 2);
  const decision = appendDecision(
    dir,
    {
      phase: stringOption(options.phase) ?? "ship",
      source: "policy",
      risk: "high",
      decision: `Halt the task (${key})`,
      rationale: `Halt: ${key}: ${options.reason}`,
      "x-esp-class": "Halt"
    },
    env
  );
  const state = updateState(
    dir,
    (s) => {
      // Keep the unfinished phases, so a resume restores them.
      const unfinished = skipUnfinished(s);
      s.halt = {
        key,
        reason: String(options.reason),
        decision: decision.id,
        at: now(env).toISOString(),
        unfinished
      };
    },
    env
  );
  const projectDir = projectDirOf(options, state);
  return {
    status: "halted",
    summary: `Halted (${key}): ${options.reason}`,
    commit: headOf(projectDir),
    pr: state.pr,
    blockers: [`${key}: ${options.reason}`],
    halt: state.halt,
    phase_status: state.phase_status
  };
}

/**
 * Phase steps in run order: plan, build (or the last milestone step), the
 * internal review rounds, then the tail.
 */
function orderedSteps(steps) {
  const ordered = [];
  const named = (n) => latestNamed(steps, n);
  if (named("plan")) ordered.push({ name: "plan", result: named("plan") });
  // The build phase ends with the aggregate build step, or with the last
  // milestone step when the loop stopped on one (it carries its blockers).
  const build = steps.filter((s) => /^build(-.+)?$/.test(s.name)).at(-1);
  if (build) ordered.push({ name: build.name, result: build.result });
  const fixes = stepsByRound(steps, "fix-review");
  const reviews = [...stepsByRound(steps, "review").entries()].sort(
    (a, b) => a[0] - b[0]
  );
  for (const [n, s] of reviews) {
    ordered.push({ name: s.name, result: s.result });
    if (fixes.has(n))
      ordered.push({ name: fixes.get(n).name, result: fixes.get(n).result });
  }
  for (const name of [WAIT_STEP, "fix-review", "merge"])
    if (named(name)) ordered.push({ name, result: named(name) });
  return { ordered, reviews: reviews.length };
}

/**
 * Outcome of the run, for summary.md and the report. The status is the one of the last phase step that ran
 * (an earlier step that did not end done was continued past), unless the task
 * halted or a loop stopped it; merged wins over done.
 */
export function buildOutcome(
  dir,
  state,
  {
    status,
    summary,
    projectDir,
    steps = readStepResults(dir),
    runRisk = null
  } = {}
) {
  const named = (n) => latestNamed(steps, n);
  const { ordered, reviews } = orderedSteps(steps);
  const last = ordered.at(-1) ?? null;
  let derived = last ? last.result.status : "done";
  if (named("merge")?.status === "merged") derived = "merged";
  if (state.stop) derived = state.stop.status;
  if (state.halt) derived = "halted";
  const carrier = last;
  const finalStatus = status ?? derived;
  // After the cleanup, HEAD is the new base: the saved facts tell the change.
  const { final } = state;
  const commits = final?.commits ?? commitsSince(projectDir, state.base_sha);
  const build = existsSync(join(dir, "state.json"))
    ? readJson(join(dir, "state.json"))
    : null;
  const milestoneCommits = build?.milestones
    ? Object.fromEntries(
        Object.entries(build.milestones)
          .filter(([, m]) => m.commit)
          .map(([id, m]) => [id, m.commit])
      )
    : {};
  // Review-fix titles in both commit.style forms: fix(review): and fix(ci):
  // (conventional), Fix review findings: and Fix CI: (plain), and fixup!.
  const reviewFixCommits = commits.filter(
    (c) =>
      /^fix(\(review\)|\(ci\))?:/.test(c.subject) ||
      /^Fix (review findings|CI):/.test(c.subject) ||
      c.subject.startsWith("fixup!")
  );
  const discovered = [];
  const seen = new Set();
  for (const { result } of steps) {
    for (const item of result.discovered_items ?? []) {
      const key = `${item.type}:${item.title}`;
      if (!seen.has(key)) {
        seen.add(key);
        discovered.push(item);
      }
    }
  }
  const loop = reviewLoop(dir, state, steps);
  const files = final?.files ?? filesSince(projectDir, state.base_sha);
  const buildStep = named("build");
  const gates =
    buildStep?.gates ??
    (Object.keys(state.gates ?? {}).length > 0 ? state.gates : undefined);
  const block = {
    status: finalStatus,
    summary:
      summary ??
      defaultSummary(
        finalStatus,
        state,
        named("merge"),
        Object.keys(milestoneCommits).length
      ),
    files_changed: files,
    commit: final?.head ?? headOf(projectDir),
    pr: state.pr,
    gates,
    max_risk: runRisk,
    outputs: {
      ...baseOutputs(state, dir),
      milestones: state.milestones ?? [],
      milestones_done:
        buildStep?.outputs?.milestones_done ?? Object.keys(milestoneCommits),
      milestone_commits: milestoneCommits,
      commits: commits.map((c) => c.sha),
      review_fix_commits: reviewFixCommits.length,
      files_count: files.length,
      internal_review: {
        rounds: reviews,
        max_rounds: state.internal_review_rounds,
        remaining: loop.remaining ?? null,
        exhausted: loop.exhausted ?? false
      },
      pr_rounds: state.pr_rounds,
      fix_review_wait: pick(named(WAIT_STEP)?.outputs, [
        "reviewers",
        "completed",
        "pending",
        "checks"
      ]),
      fix_review: pick(named("fix-review")?.outputs, [
        "mode",
        "pr",
        "rounds",
        "fixed",
        "rejected",
        "deferred",
        "open",
        "remaining",
        "exhausted"
      ]),
      merge: pick(named("merge")?.outputs, [
        "outcome",
        "merged",
        "method",
        "method_reason",
        "failing"
      ]),
      cleanup: pick(state.cleanup, ["status", "summary", "steps"]),
      stop: state.stop ?? undefined,
      halt: state.halt ?? undefined
    }
  };
  if (discovered.length > 0) block.discovered_items = discovered;
  if (!FINISHED.has(finalStatus)) {
    const blockers = [...(carrier?.result.blockers ?? [])];
    if (state.stop) blockers.unshift(state.stop.reason);
    if (state.halt) blockers.unshift(`${state.halt.key}: ${state.halt.reason}`);
    if (blockers.length > 0) block.blockers = [...new Set(blockers)];
  }
  if (block.gates === undefined) delete block.gates;
  for (const key of ["stop", "halt"])
    if (block.outputs[key] === undefined) delete block.outputs[key];
  return block;
}

function defaultSummary(status, state, merge, built) {
  const pr = state.pr ? ` ${state.pr}` : "";
  const what = state.plan_title ? `"${state.plan_title}"` : "the task";
  const milestones = state.milestones
    ? ` (${built} of ${state.milestones.length} milestones)`
    : "";
  switch (status) {
    case "merged":
      return `Merged ${what}${milestones}:${pr} with ${merge?.outputs?.method ?? "the resolved method"}.`;
    case "done":
      if (state.pr) return `Done ${what}${milestones}:${pr}.`;
      if (state.track === "inline")
        return `Committed ${state.commit ? state.commit.slice(0, 7) : "the change"} on ${state.branch ?? "the branch"}.`;
      return `Built ${what}${milestones} on ${state.branch ?? "the branch"}.`;
    case "halted":
      return `Halted ${what}${state.halt ? ` (${state.halt.key}): ${state.halt.reason}` : state.stop ? `: ${state.stop.reason}` : "."}`;
    case "awaiting-human":
      return `Waiting for a human on ${what}${pr}${state.stop ? `: ${state.stop.reason}` : "."}`;
    case "paused":
      return `Paused ${what}${milestones}${pr} to resume in a fresh session${state.stop ? `: ${state.stop.reason}` : "."}`;
    default:
      return `Failed ${what}${pr}${state.stop ? `: ${state.stop.reason}` : "."}`;
  }
}

/**
 * Hand the checks still failing at the end of a run to the next run of the
 * repository (open-failures.mjs): the carried ones, and on the inline track
 * the `failing-check` items of the steps.
 */
function handOverFailures(dir, state, env) {
  const path = join(dir, "state.json");
  const milestones = existsSync(path) ? readJson(path) : {};
  const carried = milestones.carried_failures ?? [];
  const seen = new Set(carried.map((c) => c.command));
  const found = (state.steps ?? [])
    .flatMap((s) => s.discovered_items ?? [])
    .filter(
      (d) =>
        d?.type === "failing-check" &&
        typeof d.command === "string" &&
        !seen.has(d.command)
    )
    .map((d) => ({ command: d.command, reason: d.title ?? d.evidence }));
  return syncOpenFailures(
    state.repo_dir ?? state.project_dir,
    {
      open: [...carried.filter((c) => c.status === "open"), ...found],
      resolved: carried
        .filter((c) => c.status !== "open")
        .map((c) => c.command),
      run: runJson(dir).id ?? null,
      at: now(env).toISOString()
    },
    env
  );
}

/** `open-failures [--clear <command>]`: what earlier runs left failing. */
export function cmdOpenFailures(options, env = process.env) {
  const dir = projectDirOf(options, null);
  const clear = stringOption(options.clear);
  const failures = clear
    ? syncOpenFailures(
        dir,
        { resolved: [clear], at: now(env).toISOString() },
        env
      )
    : readOpenFailures(dir, env);
  return { path: openFailuresPath(dir, env), failures };
}

export function cmdOutcome(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readState(dir);
  if (
    options.status !== undefined &&
    !OUTCOME_STATUSES.includes(options.status)
  )
    throw new ShipError(
      `--status must be one of ${OUTCOME_STATUSES.join(", ")}`,
      2
    );
  const left = handOverFailures(dir, state, env);
  const outcome = buildOutcome(dir, state, {
    status: options.status,
    summary: stringOption(options.summary) ?? undefined,
    projectDir: projectDirOf(options, state),
    runRisk: runJson(dir).max_risk ?? null
  });
  if (left.length > 0)
    outcome.outputs = { ...outcome.outputs, open_failures: left };
  return outcome;
}
