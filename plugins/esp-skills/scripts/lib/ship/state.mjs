// esp-ship state: <run-dir>/ship.json, its checks, and the helpers shared by
// the ship modules (files, git, the frozen config and its settings).
//
// ship.json is the only state file of esp-ship. It records the track (inline
// or orchestrated), the phase list of the track, the facts
// the phases produced, the step records, the loops, the limits and the stop
// or halt. The
// milestone state of the orchestrated track lives in <run-dir>/state.json
// (see milestones.mjs).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ConfigError,
  expandHome,
  findRepoRoot,
  loadConfig
} from "../../config.mjs";
import { withLock } from "../lock.mjs";
import { replaceFile } from "../replace-file.mjs";
import { now } from "../../runs.mjs";

export class ShipError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "ShipError";
    this.exitCode = exitCode;
  }
}

export const STATE_FORMAT = 1;
export const TRACKS = ["inline", "orchestrated"];

/** Every phase, in canonical order. Each track runs its own subset. */
export const PHASES = [
  "plan",
  "context",
  "branch",
  "implement",
  "build",
  "final-gates",
  "review",
  "pr",
  "fix-review",
  "merge"
];
/** The shared tail of both tracks. */
export const TAIL_PHASES = ["pr", "fix-review", "merge"];
/** Tail phases that need an open pull request. */
export const WAIT_PHASES = ["fix-review", "merge"];
/**
 * The step of the review and checks wait that starts each fix round. It is a
 * step of the fix-review phase, not a phase of its own.
 */
export const WAIT_STEP = "fix-review-wait";
export const TRACK_PHASES = {
  inline: ["context", "branch", "implement", ...TAIL_PHASES],
  orchestrated: [
    "plan",
    "branch",
    "build",
    "final-gates",
    "review",
    ...TAIL_PHASES
  ]
};
/** The phase a track cannot drop. */
export const CORE_PHASE = { inline: "implement", orchestrated: "build" };
export const PHASE_STATUSES = [
  "pending",
  "started",
  "done",
  "skipped",
  "failed"
];
export const HALT_KEYS = [
  "critical-security",
  "gates-exhausted",
  "scope-change",
  "destructive-action",
  "budget"
];
export const INTERACTIVE_MODES = ["off", "plan", "all"];
/** Claude Code model aliases of --model. */
export const MODEL_ALIASES = new Set(["opus", "sonnet", "haiku", "fable"]);
/** Model tiers of --model, resolved through defaults.models.builder.<tier>. */
export const MODEL_TIERS = new Set(["trivial", "low", "medium", "high"]);
/**
 * A harness model name (a Codex model id such as gpt-5.5-codex, or a full
 * Claude model id): letters, digits, `.`, `-`, `_`, `/` and `:`, starting with
 * a letter or digit and holding at least one digit, so a bare word that is
 * neither an alias nor a tier (a typo) is rejected.
 */
const HARNESS_MODEL = /^(?=[^0-9]*[0-9])[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/;

/** True when `value` is a --model value: an alias, a tier or a harness model name. */
export function isModelChoice(value) {
  return (
    MODEL_ALIASES.has(value) ||
    MODEL_TIERS.has(value) ||
    HARNESS_MODEL.test(value)
  );
}

/** The --model value, or null; a value isModelChoice rejects is a usage error. */
export function modelOption(value) {
  const model = stringOption(value);
  if (model !== null && !isModelChoice(model))
    throw new ShipError(
      `--model must be a model alias (${[...MODEL_ALIASES].join(", ")}), a tier (${[...MODEL_TIERS].join(", ")}) or a harness model name such as gpt-5.5-codex (letters, digits and . - _ / :, with a digit), got: ${model}`,
      2
    );
  return model;
}
/** Who merges the pull request: esp-merge, a person, or nobody (ship.merge_policy). */
export const MERGE_POLICIES = ["auto", "human", "none"];
/** CI checks the pull request runs: required ones, or none at all (no grace period). */
export const CHECKS_MODES = ["required", "none-expected"];
/** Inline phases an adopted pull request skips: it already has its commits and its pull request. */
export const ADOPT_SKIPPED = ["context", "implement", "review", "pr"];
export const ESCALATION_TRIGGERS = ["files", "design", "gates"];
export const GATE_FAILURE_LIMIT = 2;
export const SHA = /^[0-9a-f]{7,64}$/;
export const FINISHED = new Set(["done", "merged"]);

// ---------------------------------------------------------------------------
// Files and options
// ---------------------------------------------------------------------------

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new ShipError(
      `${path}: ${err.code === "ENOENT" ? "file not found" : `invalid JSON (${err.message})`}`
    );
  }
}

export function writeJson(path, data) {
  replaceFile(path, `${JSON.stringify(data, null, 2)}\n`);
}

export function runDirOf(options) {
  if (!options["run-dir"])
    throw new ShipError("--run-dir <path> is required", 2);
  const dir = resolve(expandHome(String(options["run-dir"])));
  if (!existsSync(join(dir, "run.json")))
    throw new ShipError(`Not a run directory (no run.json): ${dir}`);
  return dir;
}

export const runJson = (dir) => readJson(join(dir, "run.json"));
export const statePath = (dir) => join(dir, "ship.json");

/** A string option value, or null when absent or given without a value. */
export const stringOption = (value) =>
  value === undefined || value === null || value === true
    ? null
    : String(value);

export function positiveInt(raw, name, min = 1) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min)
    throw new ShipError(`--${name} must be an integer >= ${min}`, 2);
  return n;
}

export function parseJsonOption(raw, name) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ShipError(`--${name}: invalid JSON (${err.message})`, 2);
  }
}

export function projectDirOf(options, state) {
  return resolve(
    expandHome(
      String(
        options["project-dir"] ??
          state?.project_dir ??
          findRepoRoot(process.cwd()) ??
          process.cwd()
      )
    )
  );
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export function configOf(snapshot) {
  try {
    return loadConfig({ snapshot }).config;
  } catch (err) {
    if (err instanceof ConfigError)
      throw new ShipError(err.message, err.exitCode ?? 1);
    throw err;
  }
}

/**
 * Freeze the config once per run: a recorded snapshot wins, then the existing
 * file. A new snapshot merges the project config of projectDir over the
 * parent run snapshot (parentSnapshot) when given, else over the user config.
 */
export function freezeConfig(
  dir,
  { snapshot, projectDir, parentSnapshot } = {}
) {
  if (snapshot) return resolve(expandHome(String(snapshot)));
  const path = join(dir, "config.snapshot.json");
  if (!existsSync(path)) {
    try {
      writeJson(
        path,
        loadConfig({ projectDir, base: parentSnapshot ?? undefined }).config
      );
    } catch (err) {
      if (err instanceof ConfigError)
        throw new ShipError(err.message, err.exitCode ?? 1);
      throw err;
    }
  }
  return path;
}

/**
 * esp-ship settings for a track, from the `ship` config section, each key
 * falling back to its default.
 */
export function shipSettings(config, track = "orchestrated") {
  const ship = config?.ship ?? {};
  return {
    phases: ship.phases ?? TRACK_PHASES[track],
    internal_review_rounds: ship.internal_review_rounds ?? 2,
    worktree: ship.worktree ?? false,
    halt_on: ship.halt_on ?? HALT_KEYS,
    max_files_changed: ship.inline?.max_files_changed ?? 10,
    escalate: ship.inline?.escalate ?? true,
    // null sets no wall time limit.
    max_wall_minutes: ship.budgets?.[track]?.max_wall_minutes ?? null,
    max_milestones: ship.budgets?.orchestrated?.max_milestones ?? 12,
    max_retries_per_milestone: ship.max_retries_per_milestone ?? 2,
    // auto|on|off: `milestone init` resolves auto from the plan batches.
    parallel: ship.parallel ?? "auto",
    max_parallel: ship.max_parallel ?? 3,
    commit_per_milestone: ship.commit_per_milestone ?? true,
    gates: ship.gates ?? {},
    gates_scope: ship.gates_scope ?? "milestone",
    gates_always: ship.gates?.always ?? []
  };
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

export function git(args, cwd, env = process.env) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024
  });
  if (r.error) throw new ShipError(`git ${args[0]}: ${r.error.message}`);
  if (r.status !== 0)
    throw new ShipError(
      `git ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`
    );
  return r.stdout;
}

export function tryGit(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

export const lines = (text) =>
  String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

/** Files changed since `base`: committed, staged, unstaged and untracked. */
export function changedFiles(projectDir, base) {
  const tracked = lines(git(["diff", "--name-only", base], projectDir));
  const untracked = lines(
    git(["ls-files", "--others", "--exclude-standard"], projectDir)
  );
  return [...new Set([...tracked, ...untracked])].sort();
}

export function commitsSince(projectDir, base) {
  return lines(
    tryGit(["log", "--format=%H %s", `${base}..HEAD`], projectDir)
  ).map((line) => {
    const space = line.indexOf(" ");
    return { sha: line.slice(0, space), subject: line.slice(space + 1) };
  });
}

export const filesSince = (projectDir, base) =>
  lines(tryGit(["diff", "--name-only", `${base}..HEAD`], projectDir));

export const headOf = (projectDir) =>
  tryGit(["rev-parse", "HEAD"], projectDir)?.trim() ?? null;

// ---------------------------------------------------------------------------
// ship.json
// ---------------------------------------------------------------------------

/** Structural check of a state object; returns a list of error strings. */
export function checkState(state) {
  const errors = [];
  if (state?.state_format !== STATE_FORMAT)
    errors.push(`state_format: expected ${STATE_FORMAT}`);
  if (!TRACKS.includes(state?.track))
    errors.push(`track: expected one of ${TRACKS.join(", ")}`);
  if (typeof state?.request !== "string" || state.request.trim() === "")
    errors.push("request: expected a non-empty string");
  if (!Array.isArray(state?.phases)) errors.push("phases: expected an array");
  const allowed = TRACK_PHASES[state?.track] ?? PHASES;
  for (const name of state?.phases ?? [])
    if (!allowed.includes(name))
      errors.push(`phases: ${name} is not a ${state.track} phase`);
  for (const [name, status] of Object.entries(state?.phase_status ?? {})) {
    if (!allowed.includes(name))
      errors.push(`phase_status.${name}: not a ${state?.track} phase`);
    if (!PHASE_STATUSES.includes(status))
      errors.push(
        `phase_status.${name}: expected one of ${PHASE_STATUSES.join(", ")}`
      );
  }
  if (!INTERACTIVE_MODES.includes(state?.interactive))
    errors.push(`interactive: expected one of ${INTERACTIVE_MODES.join(", ")}`);
  if (
    !Number.isInteger(state?.internal_review_rounds) ||
    state.internal_review_rounds < 0
  )
    errors.push("internal_review_rounds: expected an integer >= 0");
  if (!Number.isInteger(state?.pr_rounds?.max) || state.pr_rounds.max < 1)
    errors.push("pr_rounds.max: expected an integer >= 1");
  if (!Number.isInteger(state?.gate_failures) || state.gate_failures < 0)
    errors.push("gate_failures: expected an integer >= 0");
  if (
    state?.merge_policy !== undefined &&
    !MERGE_POLICIES.includes(state.merge_policy)
  )
    errors.push(`merge_policy: expected one of ${MERGE_POLICIES.join(", ")}`);
  if (state?.checks !== undefined && !CHECKS_MODES.includes(state.checks))
    errors.push(`checks: expected one of ${CHECKS_MODES.join(", ")}`);
  if (state?.adopted_pr === true && state.track !== "inline")
    errors.push("adopted_pr: an adopted pull request runs on the inline track");
  if (state?.base_sha && !SHA.test(state.base_sha))
    errors.push("base_sha: expected a commit SHA");
  if (
    state?.steps !== undefined &&
    !(
      Array.isArray(state.steps) &&
      state.steps.every((r) => typeof r?.name === "string")
    )
  )
    errors.push("steps: expected a list of named step records");
  return errors;
}

export function readState(dir) {
  const path = statePath(dir);
  if (!existsSync(path))
    throw new ShipError(`No ship.json in ${dir}: run "ship.mjs init" first`);
  const state = readJson(path);
  const errors = checkState(state);
  if (errors.length > 0)
    throw new ShipError(`Invalid ${path}:\n  ${errors.join("\n  ")}`);
  return state;
}

/** Read-modify-write ship.json under its lock; returns fn's result, else the state. */
export function updateState(dir, fn, env) {
  const path = statePath(dir);
  return withLock(path, () => {
    const state = readState(dir);
    const result = fn(state);
    state.updated_at = now(env).toISOString();
    const errors = checkState(state);
    if (errors.length > 0)
      throw new ShipError(
        `Refusing to write invalid state:\n  ${errors.join("\n  ")}`
      );
    writeJson(path, state);
    return result ?? state;
  });
}

export function writeNewState(dir, state) {
  const errors = checkState(state);
  if (errors.length > 0)
    throw new ShipError(`Invalid state:\n  ${errors.join("\n  ")}`);
  withLock(statePath(dir), () => writeJson(statePath(dir), state));
}

/** Fix attempts on failing checks one session makes before the run stops. */
export const DEFAULT_CI_ATTEMPTS = 2;

/** The CI attempts of a run; one started before they existed has none used. */
export const ciAttemptsOf = (state) =>
  state.ci_attempts ?? { max: DEFAULT_CI_ATTEMPTS, done: 0 };

/** Merge conditions a fix round can clear. */
export const REPAIRABLE = ["checks", "threads", "changes-requested"];

/**
 * What a fix round can clear in a blocked merge (a `merge` step record), as a
 * list of condition names; empty when the merge was not blocked, or when it
 * also needs something no fix gives (a draft, a CI run held for an approval).
 */
export function repairable(merge, { fixCi = true } = {}) {
  const { outcome, conditions = {} } = merge?.outputs ?? {};
  if (outcome !== "blocked") return [];
  if (["draft", "ci-approval"].some((name) => conditions[name] === "fail"))
    return [];
  const failing = REPAIRABLE.filter((name) => conditions[name] === "fail");
  return !fixCi && failing.includes("checks") ? [] : failing;
}

/**
 * Put a fix round back before the merge, on top of the rounds already done, as
 * one more attempt. `counted` tells the wait that opens the round not to count
 * it again.
 */
export function reopenFixReview(s) {
  if (!s.phases.includes("fix-review")) {
    s.phases.splice(s.phases.indexOf("merge"), 0, "fix-review");
    delete s.skipped_phases?.["fix-review"];
  }
  s.phase_status["fix-review"] = "pending";
  s.phase_status.merge = "pending";
  s.pr_rounds.max = Math.max(s.pr_rounds.max, s.pr_rounds.done + 1);
  const attempts = ciAttemptsOf(s);
  s.ci_attempts = { ...attempts, done: attempts.done + 1, counted: true };
}

/** Skip the phases still pending or started (a halt, a stop or an escalation). */
export function skipUnfinished(state) {
  const unfinished = {};
  for (const p of state.phases)
    if (["pending", "started"].includes(state.phase_status[p])) {
      unfinished[p] = state.phase_status[p];
      state.phase_status[p] = "skipped";
    }
  return unfinished;
}

// ---------------------------------------------------------------------------
// Step records (the `steps` list of ship.json, see steps.mjs)
// ---------------------------------------------------------------------------

/** Steps named `<prefix>-<N>`, keyed by N. */
export function stepsByRound(steps, prefix) {
  const re = new RegExp(`^${prefix}-(\\d+)$`);
  const byRound = new Map();
  for (const s of steps) {
    const m = re.exec(s.name);
    if (m) byRound.set(Number(m[1]), s);
  }
  return byRound;
}

/** Result of the latest step with that exact name, or null. */
export const latestNamed = (steps, name) =>
  steps.filter((s) => s.name === name).at(-1)?.result ?? null;
