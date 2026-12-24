// esp-orchestrate units: the statuses every module shares, the waits of check,
// await-pr and release units, and the git housekeeping of a merged unit.
//
// Unit statuses: pending -> running (child start) -> merged or done (record),
// or a recovery (record, recover.mjs). A check, a release, or an await-pr with
// no pull request yet, waits instead: pending -> waiting (wait start) -> done, pending
// with the found pull request (an await-pr, whose child then adopts it),
// awaiting-human or failed (wait record). A pending unit with a failed,
// awaiting-human, halted, blocked or stuck dependency is blocked.
//
// Housekeeping runs inside the command that lands a merged unit (record, or
// resume), so it needs no turn of the session: housekeep.mjs tidies the
// checkout of the unit, and the result is kept on the unit and in
// housekeep/<id>.json.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "../../config.mjs";
import { housekeep } from "../../housekeep.mjs";
import { appendDecision, now } from "../../runs.mjs";
import { readJson, runDirOf, stringOption, writeJson } from "../ship/state.mjs";
import { findSession, listSessions, mapState } from "./claude-cli.mjs";
import { isAway, topoOrder } from "./graph.mjs";
import {
  OrchestrateError,
  readGraph,
  readState,
  updateState
} from "./state.mjs";

/** The scripts directory of the plugin (wait-for.mjs, worktree-setup.mjs). */
export const SCRIPTS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);
/** Bare skill name: the per-harness invocation syntax belongs in the README. */
export const ORCHESTRATE_SKILL = "esp-orchestrate";
/** Unit statuses that count as landed. */
export const LANDED = new Set(["merged", "done"]);
/** Unit statuses that stop the unit and block its dependents. */
export const STOPPED = new Set([
  "failed",
  "awaiting-human",
  "halted",
  "blocked",
  "stuck"
]);
export const TERMINAL = new Set([...LANDED, ...STOPPED]);
export const ACTIVE = new Set(["running", "waiting"]);
export const WAIT_COMMANDS = ["start", "record"];
const WAIT_RESULTS = ["done", "awaiting-human", "failed", "waiting"];

export const unitRunDir = (runDir, id) => join(runDir, "units", id);
export const waitStatePath = (runDir, id) =>
  join(runDir, "waits", `${id}.json`);
export const housekeepPath = (runDir, id) =>
  join(runDir, "housekeep", `${id}.json`);
export const resumeCommand = (runDir) =>
  `${ORCHESTRATE_SKILL} --resume --run-dir ${quoteArg(runDir)}`;

// ---------------------------------------------------------------------------
// Quoting
// ---------------------------------------------------------------------------

/** One argument for a POSIX shell: bare when safe, else single-quoted. */
export function quoteArg(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_/.,:=@%+-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export const quoteArgs = (args) => args.map(quoteArg).join(" ");

// ---------------------------------------------------------------------------
// Statuses
// ---------------------------------------------------------------------------

/**
 * The status of every unit, in dependency order: the recorded status, except
 * a pending unit with a stopped dependency, which is blocked.
 */
export function effectiveStatuses(state, graph) {
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  const out = {};
  for (const id of topoOrder(graph)) {
    const status = state.units[id]?.status ?? "pending";
    const stopped = byId
      .get(id)
      .depends_on.some((dep) => STOPPED.has(out[dep]));
    out[id] = status === "pending" && stopped ? "blocked" : status;
  }
  return out;
}

/** The first dependency of a unit that stopped, or null. */
export function stoppedDependency(unit, statuses) {
  const dep = unit.depends_on.find((d) => STOPPED.has(statuses[d]));
  return dep ? { id: dep, status: statuses[dep] } : null;
}

export const isReady = (unit, statuses) =>
  unit.depends_on.every((dep) => LANDED.has(statuses[dep]));

/** The kinds that only ever wait: they never get a child. */
export const WAIT_KINDS = ["check", "release"];

/**
 * A unit that runs as a wait: a check, a release, or an await-pr with no pull
 * request yet.
 */
export const isWaitUnit = (unit, entry) =>
  WAIT_KINDS.includes(unit.kind) || (unit.kind === "await-pr" && !entry?.pr);

/** The run status once every unit is terminal. */
export function runStatus(statuses) {
  const values = Object.values(statuses);
  const landed = values.filter((s) => LANDED.has(s)).length;
  if (landed === values.length) return "merged";
  if (landed > 0) return "partial";
  if (values.includes("halted")) return "halted";
  if (values.includes("awaiting-human")) return "awaiting-human";
  return "failed";
}

/**
 * Block the pending units with a stopped dependency and unblock the blocked
 * units whose dependencies recovered, in dependency order.
 */
export function refreshBlocked(state, graph, at) {
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  const changed = [];
  for (const id of topoOrder(graph)) {
    const entry = state.units[id];
    if (!entry) continue;
    const dep = byId
      .get(id)
      .depends_on.find((d) => STOPPED.has(state.units[d]?.status));
    if (entry.status === "pending" && dep) {
      entry.status = "blocked";
      entry.reason = `dependency ${dep} is ${state.units[dep].status}`;
      entry.ended_at = at;
      changed.push(id);
    } else if (
      entry.status === "blocked" &&
      !dep &&
      entry.reason?.startsWith("dependency ")
    ) {
      entry.status = "pending";
      entry.reason = null;
      entry.ended_at = null;
      changed.push(id);
    }
  }
  return changed;
}

/**
 * What a child needs to know about the index of its epic: `away` when it works
 * in another repository, `alone` when no other unit of the home repository
 * runs, and `merged`, the other milestones already merged.
 */
export function indexFacts(unit, graph, state) {
  const status = (id) => state.units[id]?.status;
  const others = graph.units.filter((u) => u.id !== unit.id);
  return {
    away: isAway(graph, unit),
    alone: !others.some((u) => status(u.id) === "running" && !isAway(graph, u)),
    merged: others
      .filter((u) => u.kind === "ship" && status(u.id) === "merged")
      .map((u) => u.id)
  };
}

/**
 * The packages that the releases a unit depends on published, as lines for its
 * brief.
 */
export function releasedPackages(unit, graph, state) {
  return graph.units
    .filter((u) => u.kind === "release" && unit.depends_on.includes(u.id))
    .map((u) => ({ repo: u.repo, packages: state.units[u.id]?.packages ?? [] }))
    .filter((r) => r.packages.length > 0)
    .map(
      (r) =>
        `${r.repo} published ${r.packages.map((p) => `${p.name} ${p.version}`).join(", ")}: use these versions, or newer ones`
    );
}

// ---------------------------------------------------------------------------
// Waits: check, await-pr and release units
// ---------------------------------------------------------------------------

/**
 * A JSON result given inline or as a file. A file may hold the whole output
 * of the script: its last line that parses as a JSON object wins.
 */
export function readResult(raw, name) {
  const text = stringOption(raw)?.trim();
  if (!text) throw new OrchestrateError(`--${name} <json|file> is required`, 2);
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new OrchestrateError(`--${name}: invalid JSON (${err.message})`, 2);
    }
  }
  const path = resolve(expandHome(text));
  if (!existsSync(path))
    throw new OrchestrateError(`--${name}: file not found: ${path}`);
  const content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(content);
  } catch {
    const lines = content.split(/\r?\n/).filter((l) => l.trim());
    for (const line of lines.reverse()) {
      try {
        const value = JSON.parse(line);
        if (value && typeof value === "object" && !Array.isArray(value))
          return value;
      } catch {
        // Not a JSON line: keep looking.
      }
    }
  }
  throw new OrchestrateError(`--${name}: no JSON object in ${path}`);
}

/**
 * The merge commits a release waits for: `released`, those of its milestones,
 * and `fixes`, those of the fixes added for it later.
 */
function releaseCommits(unit, { graph, state }) {
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  const commitsOf = (test) => [
    ...new Set(
      unit.depends_on
        .filter((id) => test(byId.get(id)?.kind))
        .map((id) => state.units[id]?.merge_commit)
        .filter(Boolean)
    )
  ];
  const released = commitsOf((kind) => kind !== "fix");
  if (released.length === 0)
    throw new OrchestrateError(
      `Unit ${unit.id} has nothing to release: none of ${unit.depends_on.join(", ")} has a merge commit`
    );
  return { released, fixes: commitsOf((kind) => kind === "fix") };
}

/** The arguments of the wait script of a check, await-pr or release unit. */
export function waitArgs(unit, runDir, run) {
  const args = [];
  if (unit.kind === "release") {
    if (!unit.repo_dir)
      throw new OrchestrateError(
        `Unit ${unit.id} has no checkout of ${unit.repo}: resolve its repository first`
      );
    args.push("--repo", unit.repo, "--project-dir", unit.repo_dir);
    const { released, fixes } = releaseCommits(unit, run);
    args.push("--commits", released.join(","));
    if (fixes.length > 0) args.push("--after", fixes.join(","));
    args.push("--branch", unit.release.branch);
    args.push("--workflow", unit.release.workflow);
    args.push("--merge", unit.settings.merge);
    args.push("--checks", unit.settings.checks);
  } else if (unit.kind === "check") {
    args.push("command", "--run", unit.command);
    const cwd = unit.cwd ?? unit.repo_dir;
    if (cwd) args.push("--cwd", cwd);
  } else {
    args.push("pr", "--repo", unit.repo);
    for (const key of ["head", "author", "base", "title"])
      if (unit.match?.[key]) args.push(`--${key}`, unit.match[key]);
  }
  args.push("--state", waitStatePath(runDir, unit.id), "--run-dir", runDir);
  if (unit.settings.timeout_minutes)
    args.push("--timeout-minutes", String(unit.settings.timeout_minutes));
  return args;
}

const WAIT_NAMES = { check: "command", release: "release" };

/** The wait of a check, await-pr or release unit, new or restarted. */
export function waitAction(unit, { runDir, restart, graph, state }) {
  const script = join(
    SCRIPTS_DIR,
    unit.kind === "release" ? "release.mjs" : "wait-for.mjs"
  );
  const args = waitArgs(unit, runDir, { graph, state });
  return {
    unit: unit.id,
    kind: unit.kind,
    title: unit.title,
    wait: WAIT_NAMES[unit.kind] ?? "pr",
    restart,
    state_file: waitStatePath(runDir, unit.id),
    script,
    args,
    command: `node ${quoteArg(script)} ${quoteArgs(args)}`,
    record: `wait record ${unit.id} --result <json|file>`
  };
}

function loadRun(options) {
  const dir = runDirOf(options);
  readState(dir);
  const graph = readGraph(dir);
  if (!graph)
    throw new OrchestrateError(
      `No graph.json in ${dir}: run "orchestrate.mjs intake --record" first`
    );
  return { dir, graph };
}

function unitOf(graph, id, command) {
  if (!id) throw new OrchestrateError(`${command} needs a unit ID`, 2);
  const unit = graph.units.find((u) => u.id === id);
  if (!unit)
    throw new OrchestrateError(
      `Unknown unit ${id} (units: ${graph.units.map((u) => u.id).join(", ")})`
    );
  return unit;
}

function waitStart(dir, graph, unit, env) {
  return updateState(
    dir,
    (s) => {
      if (s.phase !== "run")
        throw new OrchestrateError(
          `The run is in phase ${s.phase}: waits start only in phase run`
        );
      const entry = s.units[unit.id];
      if (!isWaitUnit(unit, entry))
        throw new OrchestrateError(
          `Unit ${unit.id} already found ${entry.pr}: start its child with "child start ${unit.id}"`
        );
      const statuses = effectiveStatuses(s, graph);
      const wait = s.waits[unit.id];
      const restart = entry.status === "waiting" && wait?.restart === true;
      if (!restart) {
        if (entry.status === "waiting")
          throw new OrchestrateError(
            `Unit ${unit.id} is already waiting: record its result with "wait record ${unit.id}"`
          );
        if (statuses[unit.id] !== "pending")
          throw new OrchestrateError(
            `Unit ${unit.id} is ${statuses[unit.id]}: only a pending unit starts its wait`
          );
        if (!isReady(unit, statuses))
          throw new OrchestrateError(
            `Unit ${unit.id} is not ready: ${unit.depends_on
              .filter((d) => !LANDED.has(statuses[d]))
              .map((d) => `${d} is ${statuses[d]}`)
              .join(", ")}`
          );
      }
      const at = now(env).toISOString();
      const action = waitAction(unit, {
        runDir: dir,
        restart,
        graph,
        state: s
      });
      s.waits[unit.id] = {
        kind: action.wait,
        status: "started",
        state_file: action.state_file,
        args: action.args,
        started_at: restart ? (wait.started_at ?? at) : at,
        restarted_at: restart ? at : null,
        restart: false,
        ended_at: null,
        summary: null
      };
      entry.status = "waiting";
      entry.started_at = entry.started_at ?? at;
      entry.ended_at = null;
      return { ...action, status: "waiting" };
    },
    env
  );
}

function waitRecord(dir, graph, unit, options, env) {
  const result = readResult(options.result, "result");
  if (!WAIT_RESULTS.includes(result?.status))
    throw new OrchestrateError(
      `--result: status must be one of ${WAIT_RESULTS.join(", ")}, got ${JSON.stringify(result?.status)}`
    );
  return updateState(
    dir,
    (s) => {
      const entry = s.units[unit.id];
      const wait = s.waits[unit.id];
      if (entry.status !== "waiting" || !wait)
        throw new OrchestrateError(
          `Unit ${unit.id} is ${entry.status}: only a waiting unit records a wait result`
        );
      const kind = result.outputs?.kind;
      if (kind !== undefined && kind !== wait.kind)
        throw new OrchestrateError(
          `--result is a ${kind} wait, unit ${unit.id} waits with ${wait.kind}`
        );
      const at = now(env).toISOString();
      wait.summary = result.summary ?? null;
      wait.deadline = result.outputs?.deadline ?? wait.deadline ?? null;
      wait.polls = result.outputs?.polls ?? wait.polls ?? null;
      const out = { unit: unit.id, wait: result.status };
      if (result.status === "waiting") return { ...out, status: "waiting" };
      wait.status = result.status;
      wait.ended_at = at;
      if (result.status === "done" && unit.kind === "await-pr") {
        const pr = result.outputs?.pr;
        if (!pr?.url)
          throw new OrchestrateError(
            "--result: a done pr wait needs outputs.pr.url"
          );
        entry.status = "pending";
        entry.pr = pr.url;
        entry.found_pr = pr;
        return {
          ...out,
          status: "pending",
          pr: pr.url,
          ready: true,
          next: `child start ${unit.id}`
        };
      }
      entry.status = result.status;
      entry.ended_at = at;
      entry.reason = result.status === "done" ? null : (result.summary ?? null);
      if (unit.kind === "release") {
        // Kept when it stops too: the wait watches the pull request.
        entry.pr = result.outputs?.pr?.url ?? null;
        entry.merge_commit = result.outputs?.pr?.merge_commit ?? null;
        entry.packages = result.outputs?.packages ?? [];
      }
      const blocked = refreshBlocked(s, graph, at);
      return { ...out, status: entry.status, reason: entry.reason, blocked };
    },
    env
  );
}

/** wait start|record <id>: the wait of a check, await-pr or release unit. */
export function cmdWait(args, options, env = process.env) {
  const [sub, id] = args;
  if (!WAIT_COMMANDS.includes(sub))
    throw new OrchestrateError(
      `wait needs a command: ${WAIT_COMMANDS.join(", ")}`,
      2
    );
  const { dir, graph } = loadRun(options);
  const unit = unitOf(graph, id, `wait ${sub}`);
  if (![...WAIT_KINDS, "await-pr"].includes(unit.kind))
    throw new OrchestrateError(
      `Unit ${unit.id} is a ${unit.kind} unit: only check, await-pr and release units wait`
    );
  if (sub === "start") return waitStart(dir, graph, unit, env);
  const recorded = waitRecord(dir, graph, unit, options, env);
  if (unit.kind === "release" && recorded.status === "done")
    appendDecision(
      dir,
      {
        phase: "run",
        source: "policy",
        risk: "low",
        decision: `Unit ${unit.id}: released ${unit.repo}`,
        rationale: readState(dir).waits[unit.id].summary ?? recorded.wait,
        refs: [unit.id]
      },
      env
    );
  return recorded;
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

function readJsonOrNull(path) {
  if (!existsSync(path)) return null;
  try {
    return readJson(path);
  } catch {
    return null;
  }
}

/**
 * The housekeep.mjs options of a merged unit, or a skipped result when its
 * base is unknown. The worktrees removed are the run's own: the one of its
 * background child and the one of its esp-ship run, never a Desktop worker's,
 * which the pool reuses. A Desktop worker may still have the branch of its last
 * unit checked out (its esp-ship run tidies it), so that branch is left alone.
 */
export function housekeepOptions(dir, unit, entry, pull) {
  const ship = readJsonOrNull(
    join(
      entry?.run_dir ?? unit.run_dir ?? unitRunDir(dir, unit.id),
      "ship.json"
    )
  );
  const child = entry?.child ?? null;
  const base = ship?.base ?? child?.base ?? null;
  if (!base)
    return {
      skip: {
        status: "skipped",
        reason: "no-base",
        summary: `The base branch of unit ${unit.id} is unknown: nothing tidied`
      }
    };
  const background = child?.launcher === "background";
  const branch = pull?.headRefName ?? ship?.branch ?? child?.branch ?? null;
  const pr = pull?.url ?? entry?.pr ?? null;
  const keepBranch = child && !background;
  return {
    options: {
      repoDir: unit.repo_dir,
      base,
      branch: branch && pr && !keepBranch ? branch : undefined,
      pr: branch && pr && !keepBranch ? pr : undefined,
      worktrees: [
        ...new Set(
          [background ? child.worktree : null, ship?.worktree].filter(Boolean)
        )
      ],
      rebases: [],
      keepOther: true
    }
  };
}

/** The units whose housekeeping waits for the end of their child. */
export const deferredUnits = (state) =>
  Object.entries(state.units)
    .filter(([, e]) => e.housekeeping?.status === "deferred")
    .map(([id]) => id);

/** Whether the session of a child works, or waits on a permission prompt. */
export function isAtWork(child, list) {
  const session = findSession(list, {
    id: child.id,
    sessionId: child.session_id
  });
  return ["working", "needs-permission"].includes(mapState(session));
}

/**
 * Whether the background child of a unit still works in its worktree, which
 * housekeeping would remove: it has not reported, and its session is busy. A
 * pull request merges before the child is done with it.
 */
function childAtWork(dir, id, entry, env) {
  const child = entry.child;
  if (child?.launcher !== "background") return false;
  const report = readJsonOrNull(join(dir, "reports", `${id}.json`));
  if (report && !(report.attempt < child.attempt)) return false;
  try {
    return isAtWork(child, listSessions(env));
  } catch {
    // The sessions cannot be listed: nothing says that it works.
    return false;
  }
}

/**
 * Tidy the checkout of a merged unit and record the result on it. Runs only
 * when the run keeps housekeeping on and the unit has a checkout. Never
 * throws: a failure is its result. Returns the result, or null when nothing
 * ran.
 */
export function housekeepUnit(dir, unitId, { pull = null } = {}, env) {
  const state = readState(dir);
  const graph = readGraph(dir);
  const unit = graph?.units.find((u) => u.id === unitId);
  const entry = state.units[unitId];
  if (
    !state.settings.housekeeping ||
    !unit?.repo_dir ||
    entry?.status !== "merged" ||
    entry.housekept
  )
    return null;
  const at = now(env).toISOString();
  if (childAtWork(dir, unitId, entry, env)) {
    const summary =
      "Its child still works in its worktree: tidied once the child ended";
    updateState(
      dir,
      (s) => {
        s.units[unitId].housekeeping = { status: "deferred", summary, at };
      },
      env
    );
    return { status: "deferred", summary, path: null };
  }
  const { skip, options } = housekeepOptions(dir, unit, entry, pull);
  let result = skip;
  if (!result)
    try {
      result = housekeep(options, env);
    } catch (err) {
      result = { status: "failed", summary: err.message };
    }
  const path = housekeepPath(dir, unitId);
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, result);
  updateState(
    dir,
    (s) => {
      Object.assign(s.units[unitId], {
        housekept: true,
        housekeeping: {
          status: result.status,
          summary: result.summary ?? null,
          reason: result.reason ?? null,
          files: result.files ?? [],
          base: result.base ?? options?.base ?? null,
          at
        }
      });
    },
    env
  );
  return { status: result.status, summary: result.summary ?? null, path };
}

/**
 * The checkouts housekeeping left alone (`dirty`) and its other issues, for
 * the outcome and the summary.
 */
export function housekeepingIssues(state, graph) {
  const dirty = [];
  const issues = [];
  for (const unit of graph.units) {
    const h = state.units[unit.id]?.housekeeping;
    if (!h) continue;
    if (h.reason === "dirty")
      dirty.push({ unit: unit.id, repo_dir: unit.repo_dir, files: h.files });
    else if (["partial", "failed"].includes(h.status))
      issues.push({
        unit: unit.id,
        repo_dir: unit.repo_dir,
        status: h.status,
        summary: h.summary
      });
  }
  return { dirty, issues };
}
