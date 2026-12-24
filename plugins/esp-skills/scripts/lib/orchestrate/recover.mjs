// esp-orchestrate recoveries: what a child that ended means for its unit, and
// the next step, with a limit on how often.
//
// `record` reads the report of the child (reports/<unit>.json) and the
// ship.json of its esp-ship run, and names one case of RECOVERIES. A unit that
// says it merged is checked on GitHub first. Each case has one first response;
// the session carries it out. After orchestrate.max_recoveries, a unit gets one
// last attempt on orchestrate.models.last_attempt, then the case becomes
// repeated-failure: the unit waits for the owner, or is stuck when the
// autonomy level asks nobody. The count starts again once the unit advances (a
// milestone finished, its pull request opened). A pull request that cannot
// merge has its own limit: esp-ship tries first, then one fresh worker.
//
// A unit that has to run again is pending with `resume: true`, so the
// scheduler offers it. A unit that needs a fix or an investigation first stays
// failed until `unit add` puts that unit in the graph and makes it wait on it.
// `unit retry` sends a stopped unit again once its cause is gone.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendDecision, markRunMerged, now } from "../../runs.mjs";
import {
  configOf,
  FINISHED,
  readJson,
  repairable,
  runDirOf,
  stringOption,
  WAIT_STEP
} from "../ship/state.mjs";
import { openCommand } from "./claude-cli.mjs";
import { actionFor, autonomyOf } from "./decide.mjs";
import { ghJson } from "./epic.mjs";
import { normalizeUnit, validateGraph } from "./graph.mjs";
import { newerVersion } from "./plugin-version.mjs";
import { OWNER } from "./queue.mjs";
import {
  newUnitEntry,
  OrchestrateError,
  readGraph,
  readState,
  updateState,
  writeGraph
} from "./state.mjs";
import {
  housekeepUnit,
  isWaitUnit,
  LANDED,
  quoteArg,
  refreshBlocked,
  SCRIPTS_DIR,
  unitRunDir
} from "./units.mjs";

/**
 * The first response to each case. `counts`: it uses up one recovery of the
 * unit. What only waits, for a reset or for the owner, does not.
 */
export const RECOVERIES = {
  // The owner stopped the child, or an older esp-ship paused on its context
  paused: { action: "resume", counts: false },
  // Becomes an investigation when no task was finished since the last start
  "time-budget": { action: "resume", counts: true },
  conflict: { action: "fix", counts: true },
  // Verification or gate attempts used up
  verification: { action: "investigate", counts: true },
  // CI fails on something the branch did not touch
  ci: { action: "investigate", counts: true },
  // Failing checks, open threads or requested changes that esp-ship could not
  // clear: a fresh worker tries, with its own limit (PR_WORKERS)
  "pr-blocked": { action: "resume", counts: true },
  // Checks still pending, or a base that kept moving
  "merge-wait": { action: "resume", counts: true },
  // A criterion that cannot be met, or a choice of the owner
  decision: { action: "decide", counts: true },
  died: { action: "resume", counts: true },
  quiet: { action: "resume", counts: true },
  permission: { action: "ask-owner", counts: false },
  "usage-limit": { action: "wait", counts: false },
  // Billing, an expired login, a missing secret
  critical: { action: "critical-stop", counts: false },
  // GitHub holds the workflow runs of the pull request for an approval
  "ci-held": { action: "critical-stop", counts: false },
  // Auto mode refused the merge of a pull request that is ready. The child has
  // reported and ended its turn, so the unit stops instead of running on
  "merge-denied": {
    action: "ask-owner",
    counts: false,
    status: "awaiting-human"
  },
  // Any other failure
  failure: { action: "investigate", counts: true }
};
export const CASES = Object.keys(RECOVERIES);
export const REPEATED = "repeated-failure";
/** The case of a merge the permission check of the child refused. */
const MERGE_DENIED = "merge-denied";
/** Fresh workers sent on a blocked pull request before the owner is asked. */
export const PR_WORKERS = 1;

const NOTES = {
  resume: "Start a new child that continues the unit",
  fix: "Add a fix unit on the branch (resolve, run the gates, push): the unit resumes after it",
  investigate:
    "Add an investigate unit: the unit resumes after it, with its findings as a note",
  decide:
    "Raise it with queue add --unit <id> --blocks <id> and run decide, then unit retry once no answer is awaited",
  "ask-owner":
    "Ask the owner to answer in the session of the child. Never start it again with wider permissions",
  wait: "Start nothing before the reset: the unit then resumes",
  "critical-stop":
    "Record it with critical add (its units, what the owner must do, a check command), push it, then critical clear once it is fixed"
};
const CASE_NOTES = {
  ci: "Add an investigate unit. When the base branch is broken, add one fix unit that blocks every unit it stops",
  "pr-blocked":
    "Start the unit again: a fresh worker tries to clear the pull request. When the report says the base branch is broken, record it with --case ci instead",
  "merge-wait": "Start the unit again: it waits for the checks and merges",
  "ci-held": `Only a person approves a held workflow run. Record it with critical add --units <id> --cause other --action "approve the held workflow run of <pr>" --check "node ${quoteArg(join(SCRIPTS_DIR, "merge-ready.mjs").replace(/\\/g, "/"))} ci-approval <pr>", and push it`,
  "merge-denied":
    "Give the owner the ways of response.owner: answer in the session of the child, merge on GitHub, or add the merge rule. Never relay an approval, never merge it from another session, and keep the worker until the pull request merged",
  quiet: "Stop the quiet child, then start a new one that continues the unit",
  [REPEATED]:
    "The unit used up its recoveries: only the owner sends it again, with unit retry --by owner"
};

const REPORT_STATUSES = [
  "merged",
  "done",
  "paused",
  "awaiting-human",
  "needs-decision",
  "failed",
  "halted"
];
/** Units with a child that reports. */
const CHILD_KINDS = ["ship", "adopt", "await-pr", "plan", "fix", "investigate"];
/** Units whose work has to land on GitHub. */
const MERGE_KINDS = ["ship", "adopt", "await-pr", "plan"];
const ADDED_KINDS = ["fix", "investigate"];
const STOPPED_STATUSES = ["failed", "halted", "awaiting-human", "stuck"];

/** esp-ship halt keys: the case, and the importance of a decision. */
const HALTS = {
  budget: ["time-budget"],
  "gates-exhausted": ["verification"],
  "scope-change": ["decision", "scope"],
  "destructive-action": ["decision", "irreversible"],
  "critical-security": ["decision", "critical-security"]
};

/**
 * Cases told by the words of a stop, the first match wins. The wording comes
 * from a model, so --case corrects a wrong guess.
 */
const WORDING = [
  // First: "the permission check denied the merge" also reads as a failed check.
  [
    MERGE_DENIED,
    /\b(?:auto mode|permission (?:check|block|rule|classifier)|classifier)\b[^.]*\b(?:denied|blocked|refused)\b[^.]*\bmerg(?:e|ing)\b|\bmerge (?:was |is )?(?:denied|blocked|refused) by (?:the )?(?:auto mode|permission|classifier)\b/i
  ],
  // The words of Claude Code itself: a report that talks about limits is none.
  ["usage-limit", /\b(?:hit|reached) your (?:[\w-]+ )?limit\b/i],
  ["ci-held", /\bCI is waiting for an approval\b|\baction_required\b/i],
  [
    "critical",
    /\bbilling\b|\bspending limit\b|\bnot logged in\b|\bexpired\b[^.]*\b(?:login|token|credentials?)\b|\b(?:login|token|credentials?)\b[^.]*\bexpired\b|\bmissing\b[^.]*\bsecrets?\b|\bsecrets?\b[^.]*\b(?:missing|not set)\b/i
  ],
  ["conflict", /\b(?:rebase|merge) conflicts?\b|\bconflicts? (?:in|with)\b/i],
  ["time-budget", /\bwall[- ]time\b|\btime budget\b/i],
  [
    "verification",
    /\bverification\b|\bverifier\b|\b(?:gates?|attempts|retries)\b[^.]*\b(?:fail\w*|exhausted|used up)\b/i
  ],
  [
    "ci",
    /\b(?:CI|checks?)\b[^.]*\bfail\w*\b|\bfail\w*\b[^.]*\b(?:CI|checks?)\b/i
  ]
];

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

const after = (at, since) =>
  !since || !at || Date.parse(at) > Date.parse(since);

/** The report of the child, or null without one newer than the last record. */
function readReport(dir, unit, since) {
  const path = join(dir, "reports", `${unit.id}.json`);
  if (!existsSync(path)) return null;
  const report = readJson(path);
  if (!REPORT_STATUSES.includes(report?.status))
    throw new OrchestrateError(
      `${path}: status must be one of ${REPORT_STATUSES.join(", ")}`
    );
  if (report.unit && report.unit !== unit.id)
    throw new OrchestrateError(`${path}: a report of unit ${report.unit}`);
  return after(report.at, since) ? report : null;
}

/**
 * How the esp-ship run of a unit ended: { status, halt, text }, or null while
 * it has not, or when that end was recorded before.
 */
function shipEnd(ship, since) {
  if (!ship) return null;
  const stop = ship.halt ?? ship.stop;
  if (stop) {
    if (!after(stop.at, since)) return null;
    const blockers = ship.steps?.at(-1)?.blockers ?? [];
    return {
      status: ship.halt ? "halted" : ship.stop.status,
      halt: ship.halt?.key ?? null,
      text: [stop.reason, ...blockers].join(". ")
    };
  }
  const left = (ship.phases ?? []).some(
    (p) => !["done", "skipped"].includes(ship.phase_status?.[p])
  );
  if (left || !ship.phases?.length) return null;
  const merged = ship.phase_status.merge === "done";
  return { status: merged ? "merged" : "done", halt: null, text: "" };
}

/** True when the run finished a task since it last started or resumed. */
function progressed(ship, shipDir) {
  const since = Date.parse(ship?.budget_started_at ?? ship?.created_at ?? "");
  if (Number.isNaN(since)) return false;
  const path = join(shipDir, "state.json");
  const milestones = existsSync(path)
    ? Object.values(readJson(path).milestones ?? {})
    : [];
  return [
    ...milestones.filter((m) => m.status === "done").map((m) => m.ended_at),
    ...milestones.flatMap((m) => (m.progress ?? []).map((p) => p.at)),
    ...(ship.steps ?? [])
      .filter((s) => s.status === "done" && s.name !== WAIT_STEP)
      .map((s) => s.at)
  ].some((at) => Date.parse(at) > since);
}

/** How far a unit is: what makes its recoveries start again when it grows. */
function markOf(shipDir, pr) {
  const path = join(shipDir, "state.json");
  const milestones = existsSync(path)
    ? Object.values(readJson(path).milestones ?? {})
    : [];
  return {
    milestones: milestones.filter((m) => m.status === "done").length,
    pr: Boolean(pr)
  };
}

const advanced = (mark, before) =>
  Boolean(before) &&
  (mark.milestones > before.milestones || (mark.pr && !before.pr));

const PR_REPO = /^https?:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/pull\/\d+\/?$/;

/** The pull request of a unit on GitHub, or null when it has none. */
function viewPull({ unit, pr, branch }, env) {
  const target = pr ?? branch;
  if (!target) return null;
  if (pr) {
    const repo = PR_REPO.exec(pr)?.[1];
    if (!repo) throw new OrchestrateError(`Not a pull request URL: ${pr}`);
    if (unit.repo && repo.toLowerCase() !== unit.repo.toLowerCase())
      throw new OrchestrateError(
        `${pr} is not a pull request of ${unit.repo}, the repository of unit ${unit.id}`
      );
  }
  const args = ["pr", "view", target];
  if (unit.repo) args.push("--repo", unit.repo);
  args.push("--json", "url,state,headRefName,mergeCommit");
  let pull;
  try {
    pull = ghJson(args, env);
  } catch (err) {
    if (!pr && /no pull requests found/i.test(err.message)) return null;
    throw err;
  }
  if (unit.kind === "ship" && branch && pull?.headRefName !== branch)
    throw new OrchestrateError(
      `${pull?.url ?? target} comes from ${pull?.headRefName}, not from ${branch}, the branch of unit ${unit.id}`
    );
  return pull;
}

/**
 * The case of a merge that did not happen, from the conditions GitHub gave, or
 * null when the run did not end on its merge step.
 */
function mergeCase(ship) {
  const steps = ship?.steps ?? [];
  const merge = steps.findLast((s) => s.name === "merge");
  if (!merge || FINISHED.has(merge.status)) return null;
  const last = Date.parse(merge.at ?? "");
  if (steps.some((s) => Date.parse(s.at ?? "") > last)) return null;
  if (repairable(merge).length > 0) return ["pr-blocked"];
  const { outcome, conditions } = merge.outputs ?? {};
  if (conditions?.["ci-approval"] === "fail") return ["ci-held"];
  if (outcome === "conflict") return ["conflict"];
  if (outcome === "behind" || outcome === "pending") return ["merge-wait"];
  // An approval, a protection rule or a draft: only the owner clears it.
  if (outcome === "protected" || conditions?.draft === "fail")
    return ["decision", "owner-only"];
  return null;
}

/** The case of a child that did not finish, and the importance of a decision. */
function nameCase({ status, halt, text, ship }) {
  if (status === "paused") return ["paused"];
  if (HALTS[halt]) return HALTS[halt];
  const blocked = mergeCase(ship);
  if (blocked) return blocked;
  const found = WORDING.find(([, pattern]) => pattern.test(text));
  if (found) return [found[0]];
  if (!["awaiting-human", "needs-decision"].includes(status))
    return ["failure"];
  // The pull request waits for the person who merges it.
  return [
    "decision",
    ship?.merge_policy === "human" ? "owner-only" : "product"
  ];
}

const shipDirOf = (dir, unit, entry) =>
  entry?.run_dir ?? unit.run_dir ?? unitRunDir(dir, unit.id);

function readShip(shipDir) {
  const path = join(shipDir, "ship.json");
  return existsSync(path) ? readJson(path) : null;
}

const pullKey = (url) => String(url).toLowerCase().replace(/\/+$/, "");

/**
 * What a fix may work on but never own: { branch(name), pull(url) } tell
 * whether a branch or a pull request belongs to another unit that is not a
 * fix. esp-ship or GitHub may have chosen it, so the graph alone does not say.
 */
function borrowedBy({ dir, state, graph, unit }) {
  const branches = new Set();
  const pulls = new Set();
  if (unit.kind === "fix")
    for (const u of graph.units) {
      if (u.kind === "fix") continue;
      const entry = state.units[u.id];
      const ship = readShip(shipDirOf(dir, u, entry));
      const repo = (other) => String(other.repo ?? "").toLowerCase();
      if (repo(u) === repo(unit))
        branches.add(u.settings?.branch ?? ship?.branch);
      for (const url of [entry?.pr, u.pr, ship?.pr])
        if (url) pulls.add(pullKey(url));
    }
  return {
    branch: (name) => Boolean(name) && branches.has(name),
    pull: (url) => Boolean(url) && pulls.has(pullKey(url))
  };
}

/** Every unit that waits for `id`, directly or not, and has not landed. */
function dependentsOf(graph, state, id) {
  const found = new Set([id]);
  for (let size = 0; size !== found.size; ) {
    size = found.size;
    for (const u of graph.units)
      if ((u.depends_on ?? []).some((d) => found.has(d))) found.add(u.id);
  }
  found.delete(id);
  return [...found].filter((u) => !LANDED.has(state.units[u]?.status));
}

// ---------------------------------------------------------------------------
// record
// ---------------------------------------------------------------------------

function loadRun(options) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  if (!graph)
    throw new OrchestrateError(
      `No graph.json in ${dir}: run "orchestrate.mjs intake --record" first`
    );
  if (!["run", "done"].includes(state.phase))
    throw new OrchestrateError(
      `The run is in phase ${state.phase}: units change only in phase run`
    );
  return { dir, state, graph };
}

function unitOf(graph, id) {
  const unit = graph.units.find((u) => u.id === id);
  if (!unit)
    throw new OrchestrateError(
      `Unknown unit ${id} (units: ${graph.units.map((u) => u.id).join(", ")})`
    );
  return unit;
}

function timeOf(raw) {
  if (raw === null) return null;
  const time = Date.parse(raw);
  if (Number.isNaN(time))
    throw new OrchestrateError(`--until is not a date and time: ${raw}`, 2);
  return new Date(time).toISOString();
}

/**
 * The limit after a unit met it. The latest reset wins, and a call that gives
 * none keeps the known one. `again`: a correction, which replaces it.
 */
function usageLimit(limit, until, { again, at }) {
  if (again) return { until };
  const known = Date.parse(limit?.until ?? "");
  if (until === null) return known > Date.parse(at) ? limit : { until };
  return known > Date.parse(until) ? limit : { until };
}

/**
 * Mark a unit merged (with its pull request) or done. The units it stopped can
 * go again. A merged unit is then housekept in the same call (units.mjs).
 */
function land({ dir, graph, unit }, { pull, pr, result }, env) {
  const facts = {
    status: pull ? "merged" : "done",
    pr: pull?.url ?? pr ?? null,
    merge_commit: pull?.mergeCommit?.oid ?? null,
    result: result ?? null
  };
  updateState(
    dir,
    (s) => {
      const at = now(env).toISOString();
      s.units[unit.id] = {
        ...newUnitEntry(),
        ...s.units[unit.id],
        ...facts,
        reason: null,
        question: null,
        resume: false,
        recovery: null,
        recorded_at: at,
        ended_at: at
      };
      refreshBlocked(s, graph, at);
    },
    env
  );
  if (pull) {
    const entry = readState(dir).units[unit.id];
    markRunMerged(shipDirOf(dir, unit, entry), { pr: pull.url }, env);
  }
  const housekeeping = pull ? housekeepUnit(dir, unit.id, { pull }, env) : null;
  return {
    unit: unit.id,
    case: null,
    ...facts,
    ...(housekeeping ? { housekeeping } : {}),
    response: { action: "none", note: "The unit landed" }
  };
}

/**
 * Land the unit when its child finished and that holds, else return its pull
 * request on GitHub when it was read. Nothing counts as merged because a child
 * says so, and a child that died may have merged before it could say so.
 */
function tryLanding(
  { dir, graph, unit, status, report, pr, branch, shipDir, borrowed },
  given,
  env
) {
  const target = { dir, graph, unit };
  const merges =
    status === "merged" ||
    (status === "done" &&
      MERGE_KINDS.includes(unit.kind) &&
      unit.settings?.merge !== "none");
  const dead = ["died", "quiet"].includes(given);
  const refuse = (why) => {
    // A named case says what to do about it.
    if (given) return;
    throw new OrchestrateError(
      `The report of unit ${unit.id} says ${status}, but ${why}: nothing is recorded. Use --case died to continue the unit`
    );
  };
  if (merges || (dead && unit.kind !== "investigate" && status !== "done")) {
    const found = viewPull({ unit, pr, branch }, env);
    const pull = borrowed.pull(found?.url) ? null : found;
    if (pull?.state === "MERGED")
      return { landed: land(target, { pull }, env) };
    if (merges)
      refuse(pull ? `${pull.url} is ${pull.state}` : "it has no pull request");
    return { pull };
  }
  if (status !== "done") return {};
  if (unit.kind !== "investigate") return { landed: land(target, { pr }, env) };
  const result = resolve(dir, report?.result ?? join(shipDir, "result.md"));
  if (existsSync(result)) return { landed: land(target, { result }, env) };
  refuse(`${result} does not exist`);
  return {};
}

/**
 * Land a unit that does not run and whose pull request someone else merged,
 * as the owner does with a blocked one. Null when it was not merged. A fix or
 * an investigation that only this unit waited for, and never started, is
 * dropped with it.
 */
function landMerged({ dir, state, graph, unit, entry }, env) {
  if (![...MERGE_KINDS, "fix"].includes(unit.kind)) return null;
  if (LANDED.has(entry.status) || entry.status === "waiting") return null;
  const ship = readShip(shipDirOf(dir, unit, entry));
  const pr = entry.pr ?? ship?.pr ?? unit.pr ?? null;
  if (!pr || borrowedBy({ dir, state, graph, unit }).pull(pr)) return null;
  const branch = unit.settings?.branch ?? ship?.branch ?? null;
  const pull = viewPull({ unit, pr, branch }, env);
  if (pull?.state !== "MERGED") return null;
  const landed = land({ dir, graph, unit }, { pull }, env);
  const dropped = [];
  updateState(
    dir,
    (s) => {
      for (const u of graph.units) {
        const e = s.units[u.id];
        if (!ADDED_KINDS.includes(u.kind) || !e || e.started_at) continue;
        if (!["pending", "blocked"].includes(e.status)) continue;
        const waiting = graph.units.filter((o) => o.depends_on.includes(u.id));
        if (!waiting.some((o) => o.id === unit.id)) continue;
        if (!waiting.every((o) => LANDED.has(s.units[o.id]?.status))) continue;
        Object.assign(e, {
          status: "done",
          reason: `Not needed: ${unit.id} was merged without it`,
          ended_at: now(env).toISOString()
        });
        dropped.push(u.id);
      }
    },
    env
  );
  appendDecision(
    dir,
    {
      phase: "run",
      source: "policy",
      risk: "low",
      decision: `Unit ${unit.id}: landed, its pull request was merged outside the run`,
      rationale: `${pull.url} is merged${dropped.length > 0 ? `; dropped ${dropped.join(", ")}` : ""}`,
      refs: [unit.id, ...dropped]
    },
    env
  );
  return { ...landed, dropped };
}

/**
 * What the owner can do about a refused merge. Auto mode takes consent only
 * from the owner's own words in the session that merges, and those words have
 * to name what is unusual: a merge that no person reviewed.
 */
function mergeWays(id, entry, pr) {
  const { session_id: session, worker } = entry.child ?? {};
  return {
    pr,
    session: {
      worker: worker ?? null,
      open: session ? openCommand(session) : `child open ${id}`,
      type: `Merge ${pr ?? "the pull request of this unit"} now, without a human review`
    },
    github: `merge ${pr ?? "it"} on GitHub: the pr-merged event then lands ${id}`,
    rule: `add the rule that merge-rule prints, then unit retry ${id}: it also covers the next merges`
  };
}

/** The status of a unit after a response. */
const STATUS_AFTER = {
  resume: "pending",
  wait: "pending",
  fix: "failed",
  investigate: "failed",
  decide: "awaiting-human",
  "critical-stop": "awaiting-human",
  // The child is alive: it goes on once the owner answers.
  "ask-owner": "running"
};

/**
 * record --unit <id> [--case <case>] [--until <time>]: land the unit, or name
 * the case and its first response. `--case` gives what the files cannot show
 * (a session that died, a permission prompt), or corrects the case they show.
 */
function recordUnit(options, env) {
  const id = stringOption(options.unit);
  if (!id) throw new OrchestrateError("record needs --unit <id>", 2);
  const given = stringOption(options.case);
  if (given !== null && !CASES.includes(given))
    throw new OrchestrateError(`--case must be one of ${CASES.join(", ")}`, 2);
  const until = timeOf(stringOption(options.until));
  if (until && given !== "usage-limit")
    throw new OrchestrateError("--until goes with --case usage-limit", 2);

  const { dir, state, graph } = loadRun(options);
  const unit = unitOf(graph, id);
  if (!CHILD_KINDS.includes(unit.kind))
    throw new OrchestrateError(
      `Unit ${id} is a ${unit.kind} unit: record reads only ${CHILD_KINDS.join(", ")} units`
    );
  const entry = state.units[id] ?? newUnitEntry();
  if (isWaitUnit(unit, entry))
    throw new OrchestrateError(
      `Unit ${id} still waits for its pull request: record its wait with "wait record ${id}"`
    );
  const again =
    given === "usage-limit" &&
    entry.status === "pending" &&
    entry.recovery?.case === "usage-limit";
  // Its child was still at work when the unit landed: tidy up now.
  if (entry.housekeeping?.status === "deferred" && !given) {
    const housekeeping = housekeepUnit(dir, id, {}, env);
    return {
      unit: id,
      case: null,
      status: entry.status,
      pr: entry.pr,
      housekeeping,
      response: { action: "none", note: "The unit landed" }
    };
  }
  if (entry.status !== "running" && !again) {
    const landed = given
      ? null
      : landMerged({ dir, state, graph, unit, entry }, env);
    if (landed) return landed;
    throw new OrchestrateError(
      `Unit ${id} is ${entry.status}: only a running unit, or one whose pull request was merged, is recorded`
    );
  }

  const shipDir = shipDirOf(dir, unit, entry);
  const ship = readShip(shipDir);
  const report = readReport(dir, unit, entry.recorded_at);
  const end = shipEnd(ship, entry.recorded_at);
  const status = report?.status ?? end?.status ?? null;
  const ownBranch = unit.settings?.branch ?? ship?.branch ?? null;
  const ownPr = report?.pr ?? ship?.pr ?? entry.pr ?? unit.pr ?? null;
  // A fix must neither adopt the pull request of another unit nor land with it.
  const borrowed = borrowedBy({ dir, state, graph, unit });
  const isBorrowed = borrowed.branch(ownBranch) || borrowed.pull(ownPr);
  const branch = isBorrowed ? null : ownBranch;
  const pr = isBorrowed ? null : ownPr;
  if (!given && !status)
    throw new OrchestrateError(
      `Nothing to record for unit ${id}: no new report, and its esp-ship run has not ended. Use --case died when its session is gone`
    );
  const { landed, pull } = tryLanding(
    { dir, graph, unit, status, report, pr, branch, shipDir, borrowed },
    given,
    env
  );
  if (landed) return landed;

  const text = [report?.summary, end?.text].filter(Boolean).join(". ");
  const guess = nameCase({ status, halt: end?.halt, text, ship });
  const named = given ?? guess[0];
  const { counts } = RECOVERIES[named];
  const max = configOf(state.config_snapshot).orchestrate.max_recoveries;
  const mark = markOf(shipDir, pr);
  const restarted = advanced(mark, entry.recovery_mark);
  const used = restarted ? 0 : (entry.recoveries ?? 0);
  const prWorkers = entry.pr_workers ?? 0;
  const ofPr = named === "pr-blocked";
  const repeated = ofPr
    ? prWorkers >= PR_WORKERS
    : counts && (max > 0 ? used > max : true);
  // The last try before the owner is asked: a fresh child, a stronger model.
  const last = !repeated && (ofPr || (counts && used === max));
  const name = repeated ? REPEATED : named;
  const stalled = named === "time-budget" && !progressed(ship, shipDir);
  const action = repeated
    ? "decide"
    : stalled
      ? "investigate"
      : RECOVERIES[named].action;
  const importance =
    action !== "decide"
      ? null
      : repeated
        ? REPEATED
        : (guess[0] === "decision" && guess[1]) || "product";
  const stuck =
    repeated && actionFor({ ...autonomyOf(state), importance }) === "apply";
  const next = stuck
    ? "stuck"
    : ((repeated ? null : RECOVERIES[named].status) ?? STATUS_AFTER[action]);
  const recoveries = used + (counts && !repeated && !ofPr ? 1 : 0);
  const reason = text || `${named}, with no reason given`;
  // A pull request that was closed without a merge is not continued.
  const knownPr = pull ? (pull.state === "OPEN" ? pull.url : null) : pr;

  let limit = null;
  updateState(
    dir,
    (s) => {
      const at = now(env).toISOString();
      const target = (s.units[id] ??= newUnitEntry());
      target.recovery = { case: name, action, at };
      if (named === "usage-limit")
        limit = s.usage_limit = usageLimit(s.usage_limit, until, { again, at });
      if (next === "running") return;
      const stopped = next !== "pending";
      Object.assign(target, {
        status: next,
        recoveries,
        recovery_mark: mark,
        pr_workers: prWorkers + (ofPr && !repeated ? 1 : 0),
        // What does not count (a limit, a pause) keeps a last attempt going.
        last_attempt: counts ? last : Boolean(entry.last_attempt),
        pr: knownPr,
        reason: stopped ? reason : null,
        resume: true,
        recorded_at: at,
        ended_at: stopped ? at : null
      });
    },
    env
  );
  if (!again)
    appendDecision(
      dir,
      {
        phase: "run",
        source: "policy",
        risk: repeated || action === "critical-stop" ? "high" : "low",
        decision: `Unit ${id} (${name}): ${action}${last ? ", last attempt" : ""}`,
        rationale: reason,
        refs: [id]
      },
      env
    );

  const response = { action, note: CASE_NOTES[name] ?? NOTES[action] };
  if (stalled && !repeated)
    response.note = `No task was finished since the last start. ${NOTES.investigate}`;
  if (action === "resume")
    response.resume = {
      how: ship ? "resume" : knownPr ? "adopt" : "start",
      run_dir: shipDir,
      pr: knownPr
    };
  if (last)
    response.note += `. Last attempt before the owner is asked: child start gives it, or the unit you add for it, the model of orchestrate.models.last_attempt`;
  if (importance) response.importance = importance;
  if (named === MERGE_DENIED) response.owner = mergeWays(id, entry, knownPr);
  if (limit) response.until = limit.until;
  if (ADDED_KINDS.includes(action))
    // One fix or investigation may serve several units.
    response.open_units = graph.units
      .filter(
        (u) =>
          ADDED_KINDS.includes(u.kind) &&
          u.id !== id &&
          !LANDED.has(state.units[u.id]?.status)
      )
      .map((u) => u.id);
  return {
    unit: id,
    case: name,
    ...(repeated ? { last_case: named } : {}),
    status: next,
    reason,
    response,
    recoveries,
    max_recoveries: max,
    last_attempt: last,
    dependents: dependentsOf(graph, state, id)
  };
}

// ---------------------------------------------------------------------------
// unit add, unit retry
// ---------------------------------------------------------------------------

/** Commands of `unit` that change a running graph. */
export const GRAPH_COMMANDS = ["add", "retry"];

const unique = (list) => [...new Set(list)];

const listOf = (value) =>
  unique(
    [value ?? []]
      .flat()
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter(Boolean)
  );

/** The one value the units share, else null. */
function shared(units, key) {
  const values = unique(units.map((u) => u[key]).filter(Boolean));
  return values.length === 1 ? values[0] : null;
}

function sendAgain(entry) {
  Object.assign(entry, {
    status: "pending",
    reason: null,
    question: null,
    ended_at: null,
    resume: true
  });
}

/**
 * unit add <id> --kind fix|investigate --brief <text>: add a unit to the
 * running graph. The units of --blocks wait for it, and the stopped ones go
 * again after it.
 */
function unitAdd(id, options, env) {
  const { dir, state } = loadRun(options);
  const kind = stringOption(options.kind);
  if (!ADDED_KINDS.includes(kind))
    throw new OrchestrateError(
      `unit add needs --kind ${ADDED_KINDS.join(" or ")}`,
      2
    );
  const brief = stringOption(options.brief)?.trim();
  if (!brief) throw new OrchestrateError("unit add needs --brief <text>", 2);
  const blocks = listOf(options.blocks);
  const files = listOf(options.files);
  let unit;
  const resumed = [];
  updateState(
    dir,
    (s) => {
      const graph = readGraph(dir);
      const blocked = blocks.map((b) => unitOf(graph, b));
      for (const u of blocked)
        if (LANDED.has(s.units[u.id]?.status))
          throw new OrchestrateError(
            `Unit ${u.id} is ${s.units[u.id].status}: it cannot wait for ${id}`
          );
      const repo =
        stringOption(options.repo) ??
        shared(blocked.length > 0 ? blocked : graph.units, "repo");
      // A fix works on what the blocked units touch, unless it says otherwise.
      // One unknown list makes the whole list unknown.
      const touched =
        kind === "fix" &&
        blocked.length > 0 &&
        blocked.every((u) => u.files?.length > 0)
          ? unique(blocked.flatMap((u) => u.files))
          : null;
      unit = normalizeUnit(
        {
          id,
          kind,
          title: stringOption(options.title)?.trim() || undefined,
          repo,
          repo_dir: shared(
            graph.units.filter((u) => u.repo === repo),
            "repo_dir"
          ),
          brief,
          files: files.length > 0 ? files : touched,
          resources:
            kind === "fix"
              ? unique(blocked.flatMap((u) => u.resources ?? []))
              : [],
          settings: { branch: stringOption(options.branch) }
        },
        {
          mergePolicy: state.settings.merge_policy,
          maxRounds: state.settings.max_rounds
        }
      );
      const next = {
        ...graph,
        units: [
          ...graph.units.map((u) =>
            blocks.includes(u.id)
              ? { ...u, depends_on: [...u.depends_on, id] }
              : u
          ),
          unit
        ]
      };
      const errors = validateGraph(next);
      if (errors.length > 0)
        throw new OrchestrateError(
          `Unit ${id} cannot be added:\n  ${errors.join("\n  ")}`
        );
      writeGraph(dir, next);
      s.units[id] = newUnitEntry();
      // The work that unblocks a last attempt is part of it.
      if (blocks.some((b) => s.units[b]?.last_attempt))
        s.units[id].last_attempt = true;
      for (const b of blocks) {
        const entry = s.units[b];
        if (!STOPPED_STATUSES.includes(entry?.status)) continue;
        // Only the owner sends a repeated failure again (unit retry).
        if (entry.recovery?.case === REPEATED) continue;
        sendAgain(entry);
        resumed.push(b);
      }
      refreshBlocked(s, next, now(env).toISOString());
      s.phase = "run";
    },
    env
  );
  return {
    unit: id,
    kind,
    status: "pending",
    repo: unit.repo,
    files: unit.files,
    blocks,
    resumed_after: resumed
  };
}

/** unit retry <id> [--by owner]: send a stopped unit again. */
function unitRetry(id, options, env) {
  const { dir, graph } = loadRun(options);
  unitOf(graph, id);
  return updateState(
    dir,
    (s) => {
      const entry = s.units[id];
      if (!STOPPED_STATUSES.includes(entry?.status))
        throw new OrchestrateError(
          `Unit ${id} is ${entry?.status ?? "pending"}: only a stopped unit is sent again`
        );
      if (entry.recovery?.case === REPEATED) {
        if (stringOption(options.by) !== OWNER)
          throw new OrchestrateError(
            `Unit ${id} used up its recoveries: only the owner sends it again (--by owner)`
          );
        Object.assign(entry, {
          recoveries: 0,
          pr_workers: 0,
          last_attempt: false
        });
      }
      sendAgain(entry);
      entry.recovery = null;
      s.phase = "run";
      refreshBlocked(s, graph, now(env).toISOString());
      return {
        unit: id,
        status: entry.status,
        recoveries: entry.recoveries ?? 0
      };
    },
    env
  );
}

/** unit add | retry <id>. */
export function cmdUnitGraph(args, options, env = process.env) {
  const [command, id] = args;
  if (!id) throw new OrchestrateError(`unit ${command} needs a unit ID`, 2);
  return command === "add"
    ? unitAdd(id, options, env)
    : unitRetry(id, options, env);
}

/**
 * What to tell the owner between two units about a newer version, once per
 * version, or null.
 */
function versionNotice(dir, state, env = process.env) {
  const version = newerVersion(state, env);
  if (!version || state.plugin_notice === version) return null;
  updateState(dir, (s) => void (s.plugin_notice = version), env);
  return `esp-skills ${version} is installed, and this run uses ${state.plugin_version}: a --resume in a fresh session would use the new one`;
}

/**
 * `record --unit <id>`: what the child of a unit came to (see recordUnit). A
 * landed unit is the moment between two units, so its answer also holds the
 * `notice` of a newer plugin version, once.
 */
export function cmdRecord(options, env = process.env) {
  const out = recordUnit(options, env);
  if (out.response?.action !== "none") return out;
  const dir = runDirOf(options);
  const notice = versionNotice(dir, readState(dir), env);
  return notice ? { ...out, notice } : out;
}
