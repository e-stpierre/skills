// Phases of esp-ship: the phase list of each track, init and resume, what to
// run next (with the role model of the phase subagent), the facts each phase
// records, the budgets and the stop.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandHome } from "../../config.mjs";
import { readPlan } from "../../plan.mjs";
import {
  appendDecision,
  cmdUpdate,
  latestPlan,
  linkParent,
  now
} from "../../runs.mjs";
import { recordSessionUsage } from "./budget.mjs";
import { finalGatesAutofix, finalGatesState, gatesFor } from "./gates.mjs";
import { grantRetry, readMilestoneState } from "./milestones.mjs";
import {
  modeOf,
  PLAN_MODES,
  REVIEW_MODES,
  reviewPlan,
  reviewSkipReason
} from "./review-gate.mjs";
import { needsCleanup } from "./cleanup.mjs";
import { reviewLoop } from "./review-loop.mjs";
import { prOptions } from "./tail.mjs";
import {
  ADOPT_SKIPPED,
  ciAttemptsOf,
  CHECKS_MODES,
  CORE_PHASE,
  configOf,
  DEFAULT_CI_ATTEMPTS,
  freezeConfig,
  GATE_FAILURE_LIMIT,
  git,
  INTERACTIVE_MODES,
  MERGE_POLICIES,
  modelOption,
  PHASE_STATUSES,
  parseJsonOption,
  positiveInt,
  projectDirOf,
  readState,
  reopenFixReview,
  repairable,
  runDirOf,
  SHA,
  ShipError,
  shipSettings,
  skipUnfinished,
  statePath,
  stringOption,
  TRACK_PHASES,
  TRACKS,
  tryGit,
  updateState,
  WAIT_PHASES,
  WAIT_STEP,
  writeNewState
} from "./state.mjs";

/**
 * Role of each orchestrated phase subagent, resolved through
 * defaults.models.<role>. `null` runs in the main session: the milestone loop
 * (build) spawns its own builders and verifiers, and the review wait wakes the
 * main session. The inline track runs every phase in the main session.
 */
export const PHASE_ROLES = {
  plan: "planner",
  context: null,
  branch: "mechanical",
  implement: null,
  build: null,
  "final-gates": null,
  review: "reviewer",
  "review-fix": "fixer",
  pr: "mechanical",
  "fix-review": "fixer",
  merge: "fixer"
};
const SKILLS = {
  plan: "esp-plan",
  context: null,
  branch: "esp-branch",
  implement: null,
  build: null,
  "final-gates": null,
  review: "esp-review",
  "review-fix": "esp-fix-review",
  pr: "esp-pr",
  "fix-review": "esp-fix-review",
  merge: "esp-merge"
};

// ---------------------------------------------------------------------------
// Phase lists
// ---------------------------------------------------------------------------

/** Skip reason of the phases an adopted pull request already did. */
export const ADOPT_REASON = "--pr: adopted pull request";

/**
 * Phases of a track, in canonical order, from the configured phases and the
 * flags. The core phase (implement, build) is required. The orchestrated track
 * always keeps `plan`: its build needs a plan file, generated, imported,
 * reused or synthesized. --no-pr drops the pull request and its wait phases,
 * --no-merge drops the merge, and internal_review_rounds 0 drops the internal review. The
 * review mode drops the internal review (pr, none) or the pull request
 * review rounds (internal, none); auto keeps the internal review until the
 * review gate decides it after the build. `adopt` (--pr, inline track only)
 * skips the phases an open pull request already did (context, implement,
 * review, pr) and waives the core phase; its wait phases need no pr phase.
 * Merge policy none drops the merge.
 */
export function resolvePhases(
  track = "orchestrated",
  configured = TRACK_PHASES[track],
  {
    noPr = false,
    noMerge = false,
    reviewRounds = 2,
    reviewMode = "auto",
    reviewSource = "default",
    adopt = false,
    mergePolicy = "auto"
  } = {}
) {
  if (!TRACKS.includes(track))
    throw new ShipError(`--track must be one of ${TRACKS.join(", ")}`, 2);
  if (adopt && track !== "inline")
    throw new ShipError(
      "--pr adopts a pull request on the inline track only",
      2
    );
  if (!MERGE_POLICIES.includes(mergePolicy))
    throw new ShipError(
      `--merge-policy must be one of ${MERGE_POLICIES.join(", ")}`,
      2
    );
  const wanted = new Set(configured);
  if (!adopt && !wanted.has(CORE_PHASE[track]))
    throw new ShipError(
      `The configured phases must include ${CORE_PHASE[track]} (${track} track)`,
      1
    );
  if (!REVIEW_MODES.includes(reviewMode))
    throw new ShipError(
      `--review-mode must be one of ${REVIEW_MODES.join(", ")}`,
      2
    );
  const review = reviewPlan(reviewMode, reviewRounds);
  const reviewReason = reviewSkipReason(reviewMode, reviewSource);
  const phases = [];
  const skipped = {};
  for (const phase of TRACK_PHASES[track]) {
    if (phase === "plan") phases.push(phase);
    else if (adopt && ADOPT_SKIPPED.includes(phase))
      skipped[phase] = ADOPT_REASON;
    else if (!wanted.has(phase))
      skipped[phase] = "not in the configured phases";
    else if (phase === "review" && reviewRounds === 0)
      skipped[phase] = "internal_review_rounds is 0";
    else if (phase === "review" && review.internal === "off")
      skipped[phase] = reviewReason;
    else if (phase === "pr" && noPr) skipped[phase] = "--no-pr";
    else if (
      WAIT_PHASES.includes(phase) &&
      (noPr || (!adopt && !wanted.has("pr")))
    )
      skipped[phase] = noPr ? "--no-pr" : "needs the pr phase";
    else if (phase === "fix-review" && !review.pr)
      skipped[phase] = reviewReason;
    else if (phase === "merge" && noMerge) skipped[phase] = "--no-merge";
    else if (phase === "merge" && mergePolicy === "none")
      skipped[phase] = "--merge-policy none";
    else phases.push(phase);
  }
  return { phases, skipped };
}

/**
 * Put the state on a track: its phases, statuses and limits. Phases both
 * tracks share (the branch, the tail) keep their progress.
 */
export function applyTrack(state, track, config) {
  const settings = shipSettings(config, track);
  const { phases, skipped } = resolvePhases(track, settings.phases, {
    noPr: state.flags.no_pr,
    noMerge: state.flags.no_merge,
    reviewRounds: state.internal_review_rounds,
    reviewMode: state.review_mode ?? "auto",
    reviewSource: state.review_mode_source ?? "default",
    adopt: Boolean(state.adopted_pr),
    mergePolicy: state.merge_policy ?? "auto"
  });
  const previous = state.phase_status ?? {};
  state.track = track;
  state.phases = phases;
  state.skipped_phases = skipped;
  state.phase_status = Object.fromEntries(
    TRACK_PHASES[track].map((p) => [
      p,
      !phases.includes(p)
        ? "skipped"
        : ["done", "started"].includes(previous[p])
          ? previous[p]
          : "pending"
    ])
  );
  state.max_wall_minutes = settings.max_wall_minutes;
  // An inline run has no plan: moving it to the orchestrated track needs a
  // plan source the plan phase can act on, honoring the plan mode.
  if (track === "orchestrated" && state.plan_source === "none")
    state.plan_source = state.plan_mode === "skip" ? "synthesize" : "generate";
  return state;
}

// ---------------------------------------------------------------------------
// init and resume
// ---------------------------------------------------------------------------

/** A pull request URL: https://<host>/<owner>/<repo>/pull/<n>. */
const PR_URL = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/i;

/** The --pr URL to adopt, or null; anything else is a usage error. */
function adoptOption(value) {
  if (value === true)
    throw new ShipError("--pr requires a pull request URL", 2);
  const pr = stringOption(value)?.trim() || null;
  if (pr !== null && !PR_URL.test(pr))
    throw new ShipError(
      `--pr must be a pull request URL (https://<host>/<owner>/<repo>/pull/<n>), got: ${pr}`,
      2
    );
  return pr;
}

/** A value option checked against its allowed values, or null when absent. */
function choiceOption(value, allowed, name) {
  const given = stringOption(value);
  if (given !== null && !allowed.includes(given))
    throw new ShipError(`--${name} must be one of ${allowed.join(", ")}`, 2);
  return given;
}

/**
 * The request of a new run: --request, else the adopted pull request, else
 * the title of the plan already in the run directory (a run started by
 * esp-plan), else its path.
 */
function requestOf(dir, options, pr = null) {
  const given = stringOption(options.request)?.trim();
  if (given) return given;
  if (pr) return `Adopt ${pr}`;
  const latest = latestPlan(dir).path;
  if (!latest)
    throw new ShipError(
      "init needs --request <text>, or a run directory that holds a plan",
      2
    );
  const { plan } = readPlan(latest);
  return plan?.title?.trim() || latest;
}

export function cmdInit(options, env = process.env) {
  const dir = runDirOf(options);
  const path = statePath(dir);
  if (existsSync(path)) {
    if (options.resume) return resumeRun(dir, env, options);
    return { state_path: path, created: false, ...readState(dir) };
  }
  if (options.resume)
    throw new ShipError(`No ship.json in ${dir}: nothing to resume`, 2);
  // Validate the options before the parent link and the frozen config.
  const pr = adoptOption(options.pr);
  const request = requestOf(dir, options, pr);
  const model = modelOption(options.model);
  // --pr pins the inline track: the pull request already holds the work.
  const track = stringOption(options.track) ?? (pr ? "inline" : "orchestrated");
  if (!TRACKS.includes(track))
    throw new ShipError(`--track must be one of ${TRACKS.join(", ")}`, 2);
  if (pr && track !== "inline")
    throw new ShipError("--pr adopts a pull request on the inline track", 2);
  if (pr && options["no-pr"])
    throw new ShipError("--pr and --no-pr cannot be combined", 2);
  choiceOption(options["merge-policy"], MERGE_POLICIES, "merge-policy");
  const checks =
    choiceOption(options.checks, CHECKS_MODES, "checks") ?? "required";
  if (options["parent-run"] === true)
    throw new ShipError("--parent-run requires a run directory", 2);
  const projectDir = projectDirOf(options, null);
  // --parent-run links both run.json files, then the frozen config starts
  // from the parent snapshot with this project config over it.
  const parentRun = stringOption(options["parent-run"])
    ? linkParent(dir, options["parent-run"], env)
    : null;
  const parentSnapshot = parentRun
    ? join(parentRun.path, "config.snapshot.json")
    : null;
  const snapshot = freezeConfig(dir, {
    projectDir,
    parentSnapshot:
      parentSnapshot && existsSync(parentSnapshot) ? parentSnapshot : null
  });
  const config = configOf(snapshot);
  const settings = shipSettings(config, track);
  const interactive =
    stringOption(options.interactive) ?? config.defaults?.interactive ?? "off";
  if (!INTERACTIVE_MODES.includes(interactive))
    throw new ShipError(
      `--interactive must be one of ${INTERACTIVE_MODES.join(", ")}`,
      2
    );
  const planMode = modeOf(
    options["plan-mode"],
    config.ship?.plan_mode,
    PLAN_MODES,
    "plan-mode"
  );
  const reviewMode = modeOf(
    options["review-mode"],
    config.ship?.review_mode,
    REVIEW_MODES,
    "review-mode"
  );
  const mergePolicy = modeOf(
    options["merge-policy"],
    config.ship?.merge_policy,
    MERGE_POLICIES,
    "merge-policy"
  );
  if (options["base-sha"] && !SHA.test(options["base-sha"]))
    throw new ShipError("--base-sha must be a commit SHA", 2);
  const at = now(env).toISOString();
  const state = {
    state_format: 1,
    workflow: "esp-ship",
    track,
    request,
    project_dir: projectDir,
    repo_dir: projectDir,
    base: stringOption(options.base) ?? config.pr?.base ?? null,
    base_sha:
      stringOption(options["base-sha"]) ??
      git(["rev-parse", "HEAD"], projectDir).trim(),
    branch: null,
    worktree: null,
    use_worktree:
      options.worktree === undefined
        ? Boolean(settings.worktree)
        : Boolean(options.worktree),
    plan_path: null,
    plan_title: null,
    plan_source: stringOption(options["plan-source"]),
    plan_mode: planMode.mode,
    plan_mode_source: planMode.source,
    review_mode: reviewMode.mode,
    review_mode_source: reviewMode.source,
    review_gate: null,
    milestones: null,
    commit: null,
    pr,
    // --pr: the run adopts an open pull request (branch, review wait, merge).
    adopted_pr: Boolean(pr),
    merge_policy: mergePolicy.mode,
    merge_policy_source: mergePolicy.source,
    checks,
    parent_run: parentRun,
    summary: null,
    interactive,
    reviewers: stringOption(options.reviewers),
    // --model pins the builder of every milestone; milestone models, reuse
    // and agent read it from here, so a resume keeps it.
    builder_model: model,
    created_at: at,
    updated_at: at,
    config_snapshot: snapshot,
    flags: {
      no_pr: Boolean(options["no-pr"]),
      no_merge: Boolean(options["no-merge"]),
      // --parallel forces milestone batches (milestone next reads it).
      parallel: Boolean(options.parallel),
      // --draft opens the pull request as a draft (else pr.draft).
      draft: Boolean(options.draft)
    },
    phases: [],
    skipped_phases: {},
    phase_status: {},
    internal_review_rounds: settings.internal_review_rounds,
    pr_rounds: {
      max:
        options["max-rounds"] !== undefined
          ? positiveInt(options["max-rounds"], "max-rounds")
          : (config["fix-review"]?.max_rounds ?? 3),
      done: 0,
      commits: 0
    },
    ci_attempts: {
      max: config["fix-review"]?.max_ci_attempts ?? DEFAULT_CI_ATTEMPTS,
      done: 0
    },
    max_files_changed: settings.max_files_changed,
    escalate: settings.escalate,
    max_milestones: settings.max_milestones,
    max_wall_minutes: settings.max_wall_minutes,
    halt_on: settings.halt_on,
    gate_failures: 0,
    gate_failure_limit: GATE_FAILURE_LIMIT,
    gate_failure_reasons: [],
    gates: {},
    escalated_from: null,
    track_history: [],
    stop: null,
    halt: null
  };
  applyTrack(state, track, config);
  writeNewState(dir, state);
  if (pr) cmdUpdate({ "run-dir": dir, pr }, env);
  if (checks === "none-expected")
    appendDecision(
      dir,
      {
        phase: "ship",
        source: "policy",
        risk: "low",
        decision: "Merge without the checks grace period",
        rationale:
          "--checks none-expected: the pull request runs no checks, so an empty check list does not wait for the grace period; failing or pending checks still block"
      },
      env
    );
  return { state_path: path, created: true, ...state };
}

/**
 * Last recorded activity of a run: the later of ship.json's updated_at (read
 * before updateState stamps it) and state.json's, which milestone finish and
 * the other milestone commands update without touching ship.json.
 */
function lastActivity(dir, shipState) {
  let milestonesAt = null;
  try {
    milestonesAt = readMilestoneState(dir).updated_at ?? null;
  } catch {
    // No milestone state (inline track, or before milestone init)
  }
  const times = [shipState.updated_at, milestonesAt].filter((t) =>
    Number.isFinite(Date.parse(t ?? ""))
  );
  if (times.length === 0) return null;
  return times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

/**
 * IDs of the Halt decisions no operator decision has lifted yet (listed in
 * its refs): the merge guard (merge-ready.mjs haltSignals) blocks on each.
 */
function openHaltDecisions(dir) {
  const path = join(dir, "decisions.jsonl");
  if (!existsSync(path)) return [];
  const decisions = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const lifted = new Set(
    decisions
      .filter((d) => d.source === "operator")
      .flatMap((d) => d.refs ?? [])
  );
  return decisions
    .filter((d) => d["x-esp-class"] === "Halt" && d.id && !lifted.has(d.id))
    .map((d) => d.id);
}

/**
 * Restore the phases a stop or a halt skipped. A halt recorded before halts
 * kept their unfinished phases restores every phase of the track that is
 * skipped without a recorded reason (skipped_phases), as pending.
 */
function restoreUnfinished(s, record) {
  if (record.unfinished) {
    for (const [p, status] of Object.entries(record.unfinished))
      if (s.phase_status[p] === "skipped") s.phase_status[p] = status;
    return;
  }
  for (const p of s.phases)
    if (s.phase_status[p] === "skipped" && !(p in (s.skipped_phases ?? {})))
      s.phase_status[p] = "pending";
}

/**
 * Give the gates that halted the run one more try: the inline gate failures
 * and the final-gates fixer rounds get one more when they are spent. The
 * milestone retries live in state.json (see grantRetry).
 */
function grantGateRetries(s) {
  const granted = [];
  if (s.gate_failures >= s.gate_failure_limit) {
    s.gate_failure_limit = s.gate_failures + 1;
    granted.push("inline gates");
  }
  const fg = s.final_gates;
  if (fg && fg.fix_rounds >= fg.max_fix_rounds) {
    fg.max_fix_rounds = fg.fix_rounds + 1;
    granted.push("final gates");
  }
  return granted;
}

/**
 * The checkout of a resumed run: the one given, when it is on the branch of
 * the run. A new child may work in another worktree than the one that stopped,
 * and git allows a branch in one worktree only, so the run follows its branch.
 */
function movedCheckout(s, options) {
  const given = stringOption(options["project-dir"]);
  if (!given || !s.branch || s.worktree) return null;
  const dir = resolve(expandHome(given));
  if (dir === resolve(s.project_dir)) return null;
  const on = tryGit(["symbolic-ref", "--short", "-q", "HEAD"], dir)?.trim();
  return on === s.branch ? dir : null;
}

/**
 * Give a run whose merge was blocked a new set of CI attempts, and a fix round
 * before the merge: the merge alone would find the same failing check.
 */
function grantCiAttempts(s) {
  const merge = (s.steps ?? []).findLast((r) => r.name === "merge");
  const fixCi = configOf(s.config_snapshot)["fix-review"]?.fix_ci ?? true;
  if (s.phase_status.merge === "done" || !s.phases.includes("merge"))
    return false;
  if (repairable(merge, { fixCi }).length === 0) return false;
  const { max, done } = ciAttemptsOf(s);
  const each =
    configOf(s.config_snapshot)["fix-review"]?.max_ci_attempts ??
    DEFAULT_CI_ATTEMPTS;
  if (each === 0) return false;
  s.ci_attempts = { max: Math.max(max, done + each), done };
  reopenFixReview(s);
  return true;
}

/**
 * Resume a run, retrying what blocked it. Any stop (awaiting-human, paused,
 * failed, halted) and any halt is lifted, and the phases it left unfinished
 * are restored, keeping the completed work. What exhausted its retries gets
 * one more: the halted or failed milestone, the inline gates, the final-gates
 * fixer round. The wall-time budget restarts at the resume. A run with no stop
 * lost its session without recording one (a usage limit, a crash, a closed
 * terminal): its idle gap is reported as `interrupted`. --model, --parallel
 * and --reviewers, when given, replace the ones recorded at init.
 */
export function resumeRun(dir, env = process.env, options = {}) {
  const model = modelOption(options.model);
  const reviewers = stringOption(options.reviewers);
  const path = statePath(dir);
  const at = now(env).toISOString();
  const lifted = [];
  let interrupted = null;
  let gateRetries = [];
  let moved = null;
  let budget = null;
  const state = updateState(
    dir,
    (s) => {
      if (model) s.builder_model = model;
      if (reviewers) s.reviewers = reviewers;
      if (options.parallel === true) s.flags = { ...s.flags, parallel: true };
      if (!s.stop && !s.halt) {
        // updateState stamps updated_at after this callback, so it still
        // holds the last activity of the lost session here.
        const since = lastActivity(dir, s);
        const gap = (Date.parse(at) - Date.parse(since ?? "")) / 60000;
        if (Number.isFinite(gap) && gap > 0)
          interrupted = { since, idle_minutes: Math.round(gap * 10) / 10 };
      }
      for (const record of [s.stop, s.halt].filter(Boolean)) {
        restoreUnfinished(s, record);
        lifted.push(
          record === s.halt
            ? { status: "halted", key: record.key, reason: record.reason }
            : { status: record.status, reason: record.reason }
        );
      }
      // A lifted critical-security halt reviews the branch again: the owner
      // fixed it, so the internal review loop schedules a fresh round.
      if (s.halt?.key === "critical-security") s.review_rerun_at = at;
      s.stop = null;
      s.halt = null;
      // A cleanup that left something gets another try.
      if (s.cleanup && s.cleanup.status !== "done") delete s.cleanup;
      // Its pull request may have merged since the run ended.
      if (s.pr && s.branch && !s.cleanup) s.cleanup_due = true;
      gateRetries = grantGateRetries(s);
      // A pause did not use up the attempts: it goes on with those left.
      if (lifted.some((l) => l.status !== "paused") && grantCiAttempts(s))
        gateRetries.push("pull request fixes");
      moved = movedCheckout(s, options);
      if (moved) s.project_dir = s.repo_dir = moved;
      budget = budgetCheck(s, new Date(at));
      s.budget_started_at = at;
      delete s.paused_minutes;
      s.resumed_at = at;
    },
    env
  );
  const milestoneRetries = grantRetry(dir, env);
  // The resumed run is running again: the merge guard reads run.json's status.
  if (existsSync(join(dir, "run.json")))
    cmdUpdate({ "run-dir": dir, status: "running" }, env);
  const log = (decision, rationale, refs) =>
    appendDecision(
      dir,
      {
        phase: "ship",
        source: "operator",
        risk: "low",
        decision,
        rationale,
        ...(refs?.length ? { refs } : {})
      },
      env
    );
  // Every Halt decision still open is lifted by the resume, so the merge
  // guard no longer blocks on it.
  const halts = openHaltDecisions(dir);
  for (const l of lifted)
    log(
      l.key
        ? `Lift the halt (${l.key}) and resume`
        : `Lift the ${l.status} stop and resume`,
      `--resume retries what stopped the run: ${l.reason}`,
      l.key ? halts : undefined
    );
  if (halts.length > 0 && !lifted.some((l) => l.key))
    log(
      `Lift the recorded halt (${halts.join(", ")}) and resume`,
      "--resume retries what stopped the run",
      halts
    );
  for (const r of milestoneRetries)
    log(
      `Grant ${r.milestone} one more attempt (attempt ${r.attempt})`,
      `--resume retries the ${r.from} milestone that blocked the build`
    );
  for (const g of gateRetries)
    log(
      `Grant the ${g} one more try`,
      "--resume retries the gates that exhausted their tries"
    );
  log(
    `Restart the wall-time budget (${budget.elapsed_minutes} min used before the resume)`,
    "--resume gives the resumed run its full wall-time budget"
  );
  if (moved)
    log(
      `Continue the run in ${moved}`,
      "--project-dir given with --resume is on the branch of the run"
    );
  if (reviewers)
    log(
      `Replace the reviewers of the resumed run: ${reviewers}`,
      "--reviewers given with --resume replaces the recorded ones"
    );
  return {
    state_path: path,
    created: false,
    resumed: lifted.length > 0,
    lifted,
    interrupted,
    retried: [...milestoneRetries.map((r) => r.milestone), ...gateRetries],
    ...state
  };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Role model of a phase subagent from defaults.models.<role>. `null` runs in
 * the main session, as does every phase of the inline track.
 */
export function phaseModel(config, phase, track = "orchestrated") {
  const role = track === "inline" ? null : PHASE_ROLES[phase];
  if (!role) return { role: null, model: null };
  const entry = config.defaults?.models?.[role];
  if (!entry?.model) return { role, model: "inherit" };
  return entry.effort
    ? { role, model: entry.model, effort: entry.effort }
    : { role, model: entry.model };
}

export function nextPhase(state) {
  return (
    state.phases.find((p) =>
      ["pending", "started"].includes(state.phase_status[p])
    ) ?? null
  );
}

/** Wall time since the budget started: at init, or at the last resume. */
export function budgetCheck(state, at) {
  const elapsed = Math.max(
    0,
    (at.getTime() - Date.parse(state.budget_started_at ?? state.created_at)) /
      60000
  );
  const max = state.max_wall_minutes;
  const exceeded = max !== null && max !== undefined && elapsed > max;
  let action = "continue";
  if (exceeded)
    action = state.halt_on.includes("budget") ? "halt" : "continue-over-budget";
  return {
    elapsed_minutes: Math.round(elapsed * 10) / 10,
    max_wall_minutes: max ?? null,
    exceeded,
    action
  };
}

/** Plan size vs the max_milestones budget. */
export function milestoneBudget(state) {
  const count = state.milestones?.length ?? 0;
  const max = state.max_milestones;
  const exceeded = max !== null && max !== undefined && count > max;
  let action = "continue";
  if (exceeded)
    action = state.halt_on.includes("budget") ? "halt" : "continue-over-budget";
  return { count, max_milestones: max ?? null, exceeded, action };
}

/** What the orchestrator runs now: the phase, its subagent model, and what it needs. */
export function dispatch(dir, state, at, config) {
  if (state.halt)
    return { action: "finish", reason: `halted (${state.halt.key})` };
  if (state.stop)
    return { action: "finish", reason: `stopped: ${state.stop.reason}` };
  // Completion comes before the budget: a run whose last phase is done (for
  // example a pull request merged after a long human merge wait) keeps its
  // outcome instead of halting on the wall time it no longer spends.
  const phase = nextPhase(state);
  if (!phase && needsCleanup(state))
    return {
      action: "cleanup",
      cwd: state.repo_dir ?? state.project_dir,
      reason: `tidy the local branch and worktrees once ${state.pr} is merged`
    };
  if (!phase)
    return { action: "finish", reason: "every phase is done or skipped" };
  const budget = budgetCheck(state, at);
  if (budget.action === "halt")
    return {
      action: "halt",
      key: "budget",
      reason: `wall time ${budget.elapsed_minutes} min over ${budget.max_wall_minutes}`,
      budget
    };
  const cwd = state.worktree ?? state.project_dir;
  const out = {
    action: "run",
    track: state.track,
    phase,
    resumed: state.phase_status[phase] === "started",
    cwd,
    budget
  };
  if (
    phase === "review" &&
    state.phase_status.review === "pending" &&
    !state.review_gate &&
    reviewPlan(state.review_mode ?? "auto", state.internal_review_rounds)
      .internal === "auto"
  )
    return {
      ...out,
      action: "review-gate",
      reason:
        "review_mode auto: run ship.mjs review-gate to decide the internal review from the diff"
    };
  if (phase === "review") {
    const loop = reviewLoop(dir, state);
    if (loop.action === "done")
      return { ...out, action: "complete", loop, reason: loop.reason };
    if (loop.action === "halt")
      return {
        ...out,
        action: "halt",
        key: loop.key,
        reason: loop.reason,
        loop
      };
    if (loop.action === "stop")
      return {
        ...out,
        action: "stop",
        status: loop.status,
        reason: loop.reason,
        loop
      };
    const sub = loop.action === "fix" ? "review-fix" : "review";
    return {
      ...out,
      sub,
      skill: SKILLS[sub],
      ...phaseModel(config, sub, state.track),
      loop
    };
  }
  const base = {
    ...out,
    skill: SKILLS[phase],
    ...phaseModel(config, phase, state.track)
  };
  if (phase === "plan") {
    const latest = latestPlan(dir).path;
    base.plan_source = state.plan_source ?? (latest ? "reuse" : "generate");
    base.latest_plan = latest;
    base.plan_mode = state.plan_mode ?? "auto";
    // reuse and synthesize need no model; import converts on sonnet.
    if (["reuse", "synthesize"].includes(base.plan_source))
      Object.assign(base, { role: null, model: null, skill: null });
    else if (base.plan_source === "import") {
      base.model = "sonnet";
      delete base.effort;
    }
  }
  if (phase === "build") {
    base.milestone_loop = true;
    base.build_resume = existsSync(join(dir, "state.json"));
    base.plan_path = state.plan_path;
  }
  if (phase === "final-gates") {
    const fg = finalGatesState(state);
    const { gates, sources, commands, fix } = gatesFor({
      projectDir: cwd,
      snapshot: state.config_snapshot,
      scope: "full"
    });
    Object.assign(base, {
      gates,
      sources,
      commands,
      autofix: finalGatesAutofix(fg, fix, config),
      runs: fg.runs,
      fix_rounds: fg.fix_rounds,
      max_fix_rounds: fg.max_fix_rounds
    });
  }
  if (phase === "fix-review") {
    // Each round starts with the review and checks wait, run by this session.
    base.rounds = state.pr_rounds.done + 1;
    base.wait_step = WAIT_STEP;
    base.wait_checks = true;
    if (state.reviewers) base.reviewers = state.reviewers;
    // A pull request that runs no checks does not wait for them to register.
    if (state.checks === "none-expected") base.checks_grace_seconds = 0;
  }
  if (phase === "branch" && state.adopted_pr) base.pr = state.pr;
  if (phase === "merge") {
    base.merge_policy = state.merge_policy ?? "auto";
    base.checks = state.checks ?? "required";
  }
  if (phase === "pr") Object.assign(base, prOptions(state, config));
  return base;
}

export function cmdNext(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const out = dispatch(dir, state, now(env), configOf(state.config_snapshot));
  // The main session pauses at a phase boundary when its own context would
  // pass ship.session.limit_tokens: a fresh session resumes the run.
  const sessionId = stringOption(options["session-id"]);
  if (!sessionId || out.action !== "run") return out;
  const session = recordSessionUsage(dir, {
    config: configOf(state.config_snapshot),
    sessionId,
    projectDir: stringOption(options["project-dir"]) ?? state.project_dir,
    milestones: existsSync(join(dir, "state.json"))
      ? readMilestoneState(dir)
      : null,
    env
  });
  if (session.action === "pause")
    return {
      ...out,
      action: "pause",
      paused_before: out.phase,
      reason: session.reason,
      session
    };
  return { ...out, session };
}

// ---------------------------------------------------------------------------
// phase: record a phase status and its facts
// ---------------------------------------------------------------------------

function firstParagraph(text) {
  const para = String(text ?? "")
    .trim()
    .split(/\r?\n\s*\r?\n/)[0];
  return para ? para.replace(/\s*\r?\n\s*/g, " ").trim() : null;
}

function planFacts(dir, state, name, status, options) {
  if (state.track !== "orchestrated") {
    if (options.plan)
      throw new ShipError("--plan is for the orchestrated track", 2);
    return null;
  }
  if (name === "plan" && status === "skipped")
    throw new ShipError(
      "The orchestrated track needs a plan file: record plan done with --plan <file> (reused, imported, generated or synthesized)",
      2
    );
  const explicit = stringOption(options.plan);
  const file = explicit
    ? resolve(expandHome(explicit))
    : name === "plan" && status === "done" && !state.plan_path
      ? latestPlan(dir).path
      : null;
  if (name === "plan" && status === "done" && !file && !state.plan_path)
    throw new ShipError(
      `No plan file: pass --plan <file> or write plan.md in ${dir}`,
      2
    );
  if (name === "build" && !state.plan_path && !file)
    throw new ShipError(
      "The build needs a plan file: record the plan phase first",
      2
    );
  if (!file) return null;
  const parsed = readPlan(file);
  if (parsed.errors.length > 0)
    throw new ShipError(
      `Plan does not parse:\n  ${parsed.errors.join("\n  ")}`
    );
  return {
    path: parsed.path,
    title: parsed.plan.title,
    overview: parsed.plan.overview,
    milestones: parsed.plan.milestones.map((m) => m.id)
  };
}

/** Record a phase status and the facts it produced (plan, branch, commit, PR, gates, summary). */
export function cmdPhase(name, options, env = process.env) {
  const dir = runDirOf(options);
  const current = readState(dir);
  const allowed = TRACK_PHASES[current.track];
  if (!allowed.includes(name))
    throw new ShipError(
      `Unknown ${current.track} phase: ${name ?? "(missing)"} (${allowed.join(", ")})`,
      2
    );
  const status = options.status;
  if (!PHASE_STATUSES.includes(status) || status === "pending")
    throw new ShipError("--status must be started, done, skipped or failed", 2);
  for (const key of ["commit", "base-sha"])
    if (options[key] && !SHA.test(options[key]))
      throw new ShipError(`--${key} must be a commit SHA`, 2);
  const gates =
    options.gates === undefined
      ? null
      : parseJsonOption(options.gates, "gates");
  const plan = planFacts(dir, current, name, status, options);
  const state = updateState(
    dir,
    (s) => {
      s.phase_status[name] = status;
      if (stringOption(options.reason))
        s.phase_reasons = {
          ...s.phase_reasons,
          [name]: String(options.reason)
        };
      if (stringOption(options.base)) s.base = options.base;
      if (options["base-sha"]) s.base_sha = options["base-sha"];
      if (plan) {
        s.plan_path = plan.path;
        s.plan_title = plan.title;
        s.milestones = plan.milestones;
        s.summary ??= firstParagraph(plan.overview);
      }
      if (stringOption(options.branch) && options.branch !== s.branch) {
        s.branch = options.branch;
      }
      if (options.commit && options.commit !== s.commit)
        s.commit = options.commit;
      if (stringOption(options.pr) && options.pr !== s.pr) s.pr = options.pr;
      if (stringOption(options.summary))
        s.summary = String(options.summary).trim();
      if (gates) s.gates = { ...s.gates, ...gates };
    },
    env
  );
  const runFields = {};
  for (const key of ["branch", "base", "pr"])
    if (stringOption(options[key])) runFields[key] = options[key];
  if (Object.keys(runFields).length > 0)
    cmdUpdate({ "run-dir": dir, ...runFields }, env);
  const out = {
    phase: name,
    status,
    next: nextPhase(state),
    phase_status: state.phase_status
  };
  if (plan) out.milestones = milestoneBudget(state);
  return out;
}

// ---------------------------------------------------------------------------
// stop
// ---------------------------------------------------------------------------

/** Record that a loop or phase stopped the task (the result status follows it). */
export function cmdStop(options, env = process.env) {
  const dir = runDirOf(options);
  const statuses = ["awaiting-human", "paused", "failed", "halted"];
  if (!statuses.includes(options.status))
    throw new ShipError(`--status must be one of ${statuses.join(", ")}`, 2);
  if (!stringOption(options.reason))
    throw new ShipError("stop needs --reason <text>", 2);
  return updateState(
    dir,
    (s) => {
      // Keep the unfinished phases, so a resume after an awaiting-human stop restores them.
      const unfinished = skipUnfinished(s);
      s.stop = {
        status: options.status,
        reason: String(options.reason),
        at: now(env).toISOString(),
        unfinished
      };
    },
    env
  ).stop;
}
