// esp-orchestrate Desktop launcher: the pool of Desktop workers (D7, D8).
//
// Desktop starts a session only on a turn the owner typed, but takes messages
// on any turn. So the orchestrator opens its workers on the launch turn and
// reuses them: a worker gets the brief of a unit by message, and is cleared
// once the unit is recorded as finished. The model of a worker never changes,
// since the app can stop on a model change to ask the owner, which holds the
// whole run: the pool opens workers of several models, and a unit takes a free
// one that runs its model. A script cannot call
// a session tool: each command returns the tool calls for the session to
// make (`calls`), and the session tells the result back (`started`,
// `refused`, `cleared`).
//
// The pool lives in orchestrate.json (`pool.workers`): per worker its session
// ID, its worktree (the app's own, D8), its model, and `free`, `assigned` to a
// unit, `lost` (its session is gone, or it refused a call) or `archived`. A
// worker works in the worktree the app made for it: the brief of a unit
// starts by moving that worktree to the unit's branch from the latest base,
// with nothing uncommitted left behind, then runs the worktree setup.
//
// With no free worker on that model, or after a refused call, launch.mjs gives the unit a
// background child instead (launch-background.mjs).

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { now } from "../../runs.mjs";
import { configOf, runDirOf, stringOption } from "../ship/state.mjs";
import { defaultBranchOf } from "../ship/workspace.mjs";
import { CHILD_KINDS, writeChildBrief } from "./brief-child.mjs";
import {
  findSession,
  listSessions,
  mapState,
  childCommands,
  openCommand
} from "./claude-cli.mjs";
import {
  branchOf,
  freeBranch,
  leftWorktrees,
  loadUnit,
  modelOf,
  openPrOf,
  SETUP_SCRIPT,
  startedRun,
  worktreePathOf
} from "./launch-background.mjs";
import {
  indexFacts,
  isWaitUnit,
  LANDED,
  quoteArg,
  releasedPackages,
  unitRunDir
} from "./units.mjs";
import { isOutside, poolOf as plannedPool, scopeOf } from "./schedule.mjs";
import {
  MAX_PARALLEL_LIMIT,
  OrchestrateError,
  readGraph,
  readState,
  updateState
} from "./state.mjs";

export const LAUNCHER = "desktop";
export const WORKER_STATUSES = ["free", "assigned", "lost", "archived"];
/** The session tools of Desktop each call names; the session maps the input. */
export const SESSION_TOOLS = {
  open: "mcp__ccd_session__start_session",
  message: "SendMessage",
  clear: "mcp__ccd_session_mgmt__clear_session",
  archive: "mcp__ccd_session_mgmt__archive_session"
};
/** The calls a session may report as refused. */
export const REFUSABLE_CALLS = ["message", "clear"];
/** Recorded cases after which a unit keeps its worker: it resumes there. */
const HOLD_CASES = ["paused", "usage-limit", "pr-blocked", "merge-denied"];
/** Model families from the smallest to the largest. */
const MODEL_FAMILIES = ["haiku", "sonnet", "opus"];
const DEFAULT_ORCHESTRATOR_MODEL = "opus";
/** The workers a pool opens at least, by model family. */
export const POOL_MIN = { opus: 2, sonnet: 1 };

const slash = (path) => String(path).replace(/\\/g, "/");
const pathArg = (path) => quoteArg(slash(path));

const slug = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Desktop limits of start_session: a title under 60, a name of [a-z0-9-] up to 24. */
const TITLE_MAX = 59;
const NAME_MAX = 24;

/** The session name of a worker: `w<n>-<run slug>`, cut to 24 characters. */
export function sessionName(id, run) {
  return `${id.toLowerCase()}-${run}`.slice(0, NAME_MAX).replace(/-+$/, "");
}

const call = (tool, input, note) => ({
  tool: SESSION_TOOLS[tool],
  purpose: tool,
  input,
  note
});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/** The rank of a model by its family (haiku < sonnet < opus), or null. */
export function modelRank(model) {
  const name = String(model ?? "").toLowerCase();
  const i = MODEL_FAMILIES.findIndex((f) => name.includes(f));
  return i === -1 ? null : i;
}

/**
 * The model a worker gets: the unit's, unless it is above the orchestrator's
 * or cannot be compared with it, which would make Desktop ask the owner: the
 * worker then gets the orchestrator's. Returns `{ model, narrowed }`.
 */
export function workerModel(model, orchestrator) {
  if (!model) return { model: orchestrator, narrowed: false };
  const asked = modelRank(model);
  const top = modelRank(orchestrator);
  if (asked !== null && top !== null && asked <= top)
    return { model, narrowed: false };
  if (model === orchestrator) return { model, narrowed: false };
  return { model: orchestrator, narrowed: true };
}

/**
 * Whether a worker already runs the model asked for: the same name, or the
 * bare family (`opus`) of the model it has. A full ID asked of a worker known
 * only by its family is not settled, so it does not have it.
 */
export function hasModel(current, asked) {
  const have = String(current ?? "").toLowerCase();
  const want = String(asked ?? "").toLowerCase();
  if (!have || !want) return false;
  return (
    have === want ||
    (MODEL_FAMILIES.includes(want) && modelRank(have) === modelRank(want))
  );
}

const orchestratorModel = (options, config) =>
  stringOption(options["orchestrator-model"]) ??
  config.orchestrate?.models?.ship?.model ??
  DEFAULT_ORCHESTRATOR_MODEL;

/**
 * The models of the workers to open, one per missing worker: first what the
 * open ones lack of POOL_MIN, then the ship model. Each family takes the name
 * the config gives it, and none is above the orchestrator's.
 */
export function missingModels(count, open, config, top) {
  const ranks = open.map((w) => modelRank(w.model));
  const models = config.orchestrate?.models ?? {};
  const named = Object.values(models).map((m) => m?.model);
  const wanted = [];
  for (const [family, min] of Object.entries(POOL_MIN)) {
    const rank = modelRank(family);
    const have = ranks.filter((r) => r === rank).length;
    const name = named.find((m) => modelRank(m) === rank) ?? family;
    wanted.push(...Array(Math.max(0, min - have)).fill(name));
  }
  while (wanted.length < count) wanted.push(models.ship?.model ?? null);
  return wanted.slice(0, count).map((m) => workerModel(m, top).model);
}

// ---------------------------------------------------------------------------
// The pool
// ---------------------------------------------------------------------------

export const workersOf = (state) => state.pool?.workers ?? [];

const summary = (w) => ({
  id: w.id,
  status: w.status,
  unit: w.unit ?? null,
  model: w.model ?? null,
  session_id: w.session_id,
  clear: w.clear?.status ?? null
});

/** The sessions the CLI lists, or null when it cannot tell. */
function liveSessions(env) {
  try {
    return listSessions(env);
  } catch {
    return null;
  }
}

/** Whether the session of a worker is alive; an unknown list counts as alive. */
function alive(worker, list) {
  if (list === null) return true;
  const session = findSession(list, { sessionId: worker.session_id });
  return mapState(session) !== "gone";
}

/**
 * The Git common directory of a checkout or worktree, normalized for
 * comparison, or null when Git cannot tell (a missing folder, no repository).
 */
function commonDirOf(path) {
  if (!path || !existsSync(path)) return null;
  const res = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: path, encoding: "utf8", windowsHide: true }
  );
  if (res.status !== 0) return null;
  const dir = slash(res.stdout.trim()).replace(/\/+$/, "");
  return process.platform === "win32" ? dir.toLowerCase() : dir;
}

/**
 * Whether a worker's worktree belongs to the repository of `common` (the
 * unit's checkout): a worker opened in another repository would do the unit's
 * work there. Unknown on either side counts as a match.
 */
function sameRepo(worker, common) {
  if (common === null) return true;
  const own = commonDirOf(worker.worktree);
  return own === null || own === common;
}

/** Mark workers as lost, in the state `s`: they take no unit any more. */
function markLost(s, ids, at, reason = "its session is gone") {
  for (const w of workersOf(s))
    if (ids.includes(w.id)) {
      w.status = "lost";
      w.unit = null;
      w.reason = reason;
      w.lost_at = at;
    }
}

/**
 * `child workers`: the pool and the calls that open the missing workers. The
 * size is `--count`, else the plan's (`pool`): min(max_parallel, peak) +
 * pool_spare, and at least POOL_MIN while a unit is left. Writes nothing: `child started` records each opened worker.
 */
export function listWorkers(options) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  const config = configOf(state.config_snapshot);
  const countText = stringOption(options.count);
  let size;
  // What each repository with work left needs. One is enough to matter: it may
  // not be the home one, and the open workers may be of another.
  let repos = [];
  if (countText !== null) {
    size = Number(countText);
    if (!Number.isInteger(size) || size < 0)
      throw new OrchestrateError("--count must be a whole number from 0", 2);
  } else {
    if (!graph)
      throw new OrchestrateError(
        `No graph.json in ${dir}: run "orchestrate.mjs intake --record" first`
      );
    // A unit outside --only needs no worker, like a landed one.
    const scope = scopeOf(graph, state.settings.only);
    const done = (id) =>
      LANDED.has(state.units[id]?.status) || isOutside(scope, id);
    const planned = plannedPool(graph, done, {
      max: Math.min(state.settings.max_parallel, MAX_PARALLEL_LIMIT),
      spare: config.orchestrate?.pool_spare ?? 2
    });
    size = planned.workers;
    repos = planned.repos;
  }
  const workers = workersOf(state);
  const open = workers.filter((w) => ["free", "assigned"].includes(w.status));
  // The folder each missing worker opens in: null for the one of this session.
  const folders = [];
  if (repos.length === 0)
    folders.push(...Array(Math.max(0, size - open.length)).fill(null));
  const home = commonDirOf(state.project_dir);
  for (const { repo_dir: folder, workers: needed } of repos) {
    const common = commonDirOf(folder);
    const have = open.filter((w) => sameRepo(w, common)).length;
    folders.push(
      ...Array(Math.max(0, needed - have)).fill(
        common === null || common === home ? null : folder
      )
    );
  }
  // Enough workers for each model of POOL_MIN, unless --count says otherwise.
  const least = Object.values(POOL_MIN).reduce((a, b) => a + b, 0);
  if (countText === null && size > 0)
    while (open.length + folders.length < least)
      folders.push(folders.at(-1) ?? null);
  const missing = folders.length;
  let next = workers.reduce(
    (n, w) => Math.max(n, Number(w.id.slice(1)) || 0),
    0
  );
  const models = missingModels(
    missing,
    open,
    config,
    orchestratorModel(options, config)
  );
  const run = slug(basename(dir));
  const calls = [];
  for (const [i, folder] of folders.entries()) {
    const id = `W${++next}`;
    const model = models[i];
    calls.push({
      ...call(
        "open",
        {
          title: `${run} ${id}`.slice(0, TITLE_MAX),
          name: sessionName(id, run),
          model,
          initiation: "user_asked",
          use_worktree: true,
          ...(folder ? { cwd: folder } : {}),
          background: `This session is worker ${id} of the pool of an esp-orchestrate run (${slash(dir)}). The orchestrator session sends it the brief of one unit at a time by message, and clears it once the unit is recorded as finished. It works only in its own worktree.`,
          prompt: `You are worker ${id} of the orchestrator run ${slash(dir)}. Take no work yet: reply READY and end your turn. Your work comes later, by message.`
        },
        `Only on a turn the owner typed. The app opens it in a worktree of its own (use_worktree)${folder ? `. The owner must have trusted ${slash(folder)} in Desktop: when the app asks for it, tell them, and make this call again once they did` : ""}`
      ),
      worker: id,
      then: `child started ${id} --session-id <session ID> --worktree <its worktree> --model ${model}`
    });
  }
  return {
    size,
    workers: workers.map(summary),
    free: workers.filter((w) => w.status === "free").length,
    missing,
    calls
  };
}

/** `child started <worker>`: record an opened worker as free. */
export function recordWorker(options, env = process.env) {
  const dir = runDirOf(options);
  const id = stringOption(options.worker);
  if (!id || !/^W\d+$/.test(id))
    throw new OrchestrateError("child started needs a worker ID: W<n>", 2);
  const sessionId = stringOption(options["session-id"]);
  const worktree = stringOption(options.worktree);
  if (!sessionId || !worktree)
    throw new OrchestrateError(
      "child started needs --session-id <id> and --worktree <path>",
      2
    );
  // Never guessed: it decides which units the worker takes.
  const model =
    stringOption(options.model) ??
    stringOption(options["orchestrator-model"]) ??
    null;
  if (!model)
    throw new OrchestrateError(
      "child started needs --model <model>: the model of the call that opened the worker",
      2
    );
  const at = now(env).toISOString();
  const worker = {
    id,
    session_id: sessionId,
    worktree,
    model,
    status: "free",
    unit: null,
    clear: null,
    reason: null,
    opened_at: at,
    assigned_at: null,
    freed_at: at
  };
  updateState(
    dir,
    (s) => {
      s.pool ??= { workers: [] };
      const found = s.pool.workers.findIndex((w) => w.id === id);
      if (
        found !== -1 &&
        ["free", "assigned"].includes(s.pool.workers[found].status)
      )
        throw new OrchestrateError(
          `Worker ${id} is ${s.pool.workers[found].status}: it is already in the pool`
        );
      if (
        s.pool.workers.some(
          (w) =>
            w.id !== id && w.session_id === sessionId && w.status !== "lost"
        )
      )
        throw new OrchestrateError(`Session ${sessionId} is already a worker`);
      if (found === -1) s.pool.workers.push(worker);
      else s.pool.workers[found] = worker;
    },
    env
  );
  return { worker: summary(worker), worktree };
}

// ---------------------------------------------------------------------------
// Assignment
// ---------------------------------------------------------------------------

/** The first section of a worker's brief: move the worktree, then set it up. */
function prelude({ worker, held, branch, base, repo, dir }) {
  const wt = pathArg(worker.worktree);
  if (held)
    return [
      "## First: Your Worktree",
      "",
      `- ${wt} already holds this unit${branch ? ` on ${quoteArg(branch)}` : ""}: stay on it, keep its commits, and reset nothing.`,
      // A fix that took the branch left this worktree detached on an old commit.
      ...(branch
        ? [
            `- \`git -C ${wt} switch ${quoteArg(branch)}\` first: it changes nothing when the worktree is on the branch, and brings back the commits of a fix when it was detached.`
          ]
        : [])
    ];
  const move = branch
    ? `\`git -C ${wt} fetch origin\`, then \`git -C ${wt} switch ${quoteArg(branch)}\` when that branch exists, locally or on origin, else \`git -C ${wt} switch -c ${quoteArg(branch)} --no-track origin/${quoteArg(base)}\`.`
    : `\`git -C ${wt} fetch origin\`, then \`git -C ${wt} switch --detach origin/${quoteArg(base)}\`.`;
  return [
    "## First: Move the Worktree",
    "",
    `1. \`git -C ${wt} status --porcelain\` must print nothing. Else change nothing, and report \`failed\` with the files left uncommitted.`,
    `2. ${move}`,
    `3. \`node ${pathArg(SETUP_SCRIPT)} --worktree ${wt} --project-dir ${pathArg(repo)} --run-dir ${pathArg(dir)} --config-ref origin/${quoteArg(base)}\` must print status done.`
  ];
}

/**
 * Assign a unit to a worker on its model: the one that holds it (a paused unit
 * resumes there), else a free one. Returns the calls (send the brief) and
 * records the assignment, or `{ fallback: <reason> }` when no worker can take
 * it. No call ever changes the model of a worker.
 */
export function assignWorker(options, env = process.env) {
  const id = stringOption(options.unit);
  const { dir, state, graph, unit, entry } = loadUnit(options, id, "start");
  if (!CHILD_KINDS.includes(unit.kind) || isWaitUnit(unit, entry))
    throw new OrchestrateError(
      CHILD_KINDS.includes(unit.kind)
        ? `Unit ${id} still waits for its pull request: start its wait with "wait start ${id}"`
        : `Unit ${id} is a ${unit.kind} unit: only ${CHILD_KINDS.join(", ")} units get a child`
    );
  if (state.phase !== "run")
    throw new OrchestrateError(
      `The run is in phase ${state.phase}: children start only in phase run`
    );
  if (LANDED.has(entry?.status))
    throw new OrchestrateError(
      `Unit ${id} is ${entry.status}: nothing to start`
    );
  if (entry?.status === "running" && entry.child?.launcher === LAUNCHER)
    throw new OrchestrateError(
      `Unit ${id} already has a live child (worker ${entry.child.worker}): wait for its report, or record it first`
    );

  const workers = workersOf(state);
  const list = liveSessions(env);
  const gone = workers
    .filter((w) => ["free", "assigned"].includes(w.status) && !alive(w, list))
    .map((w) => w.id);
  const repo = unit.repo_dir ?? state.project_dir ?? null;
  if (!repo)
    throw new OrchestrateError(
      `Unit ${id} has no checkout${unit.repo ? ` of ${unit.repo}` : ""}: resolve its repository first`
    );
  const config = configOf(state.config_snapshot);
  const top = orchestratorModel(options, config);
  const asked = modelOf(unit, config, options, entry);
  const { model: wanted, narrowed } = workerModel(asked.model, top);
  const holding = workers.find(
    (w) => w.status === "assigned" && w.unit === id && !gone.includes(w.id)
  );
  // A last attempt may ask for another model: the unit then leaves its worker.
  const holder = hasModel(holding?.model, wanted) ? holding : undefined;
  const left = holding && !holder ? holding.id : null;
  // A free worker takes the unit only when its worktree belongs to the
  // unit's repository: the brief moves that worktree, never another checkout.
  const common = holder ? null : commonDirOf(repo);
  const free = workers.filter(
    (w) => w.status === "free" && !gone.includes(w.id)
  );
  const near = free.filter((w) => sameRepo(w, common));
  const fits = near.filter((w) => hasModel(w.model, wanted));
  const worker = holder ?? fits[0] ?? null;
  const at = now(env).toISOString();
  const lose = (s) => {
    markLost(s, gone, at);
    if (left)
      markLost(s, [left], at, `unit ${id} left it for a worker on ${wanted}`);
  };
  if (!worker) {
    if (gone.length > 0 || left) updateState(dir, lose, env);
    const busy = workers.filter((w) => w.status === "assigned");
    const refused = busy.filter((w) => w.clear?.status === "refused");
    const other = free.length - near.length;
    const reason =
      workers.length === 0
        ? "no Desktop worker is open"
        : `no free Desktop worker on ${wanted}${other ? ` in ${slash(repo)}` : ""} (${busy.length} assigned${near.length ? `, ${near.length} free on another model` : ""}${other ? `, ${other} free in another repository` : ""}${refused.length ? `, ${refused.map((w) => w.id).join(", ")} refused a clear` : ""}${gone.length ? `, ${gone.join(", ")} lost` : ""})`;
    return { fallback: reason, lost: [...gone, ...(left ? [left] : [])] };
  }

  const model = worker.model;
  const base = stringOption(options.base) ?? defaultBranchOf(repo) ?? "main";
  const branch = branchOf(unit, dir);
  const held = Boolean(holder);
  // Another worker's worktree, or the unit's own background worktree, left
  // on the branch would make the switch fail.
  const detached = freeBranch(state, branch, worker.worktree, [
    worktreePathOf(config, dir, unit, repo),
    ...leftWorktrees(state, id)
  ]);
  const attempt = (entry?.attempts ?? 0) + 1;
  const resume = startedRun(unit, dir);
  const brief = writeChildBrief(unit, {
    runDir: dir,
    worktree: worker.worktree,
    attempt,
    base,
    epic: graph.epic ?? null,
    ...indexFacts(unit, graph, state),
    released: releasedPackages(unit, graph, state),
    resume,
    pr: openPrOf(unit, entry, resume),
    autonomy: state.settings.autonomy ?? config.orchestrate?.autonomy,
    prelude: prelude({ worker, held, branch, base, repo, dir })
  });
  const calls = [
    // A last attempt starts with no memory of the ones that failed.
    ...(held && entry?.last_attempt
      ? [
          call(
            "clear",
            { session_id: worker.session_id },
            "First: a fresh context for the last attempt. When it is refused, go on with the next calls"
          )
        ]
      : []),
    call(
      "message",
      { to: worker.session_id, message: brief.prompt },
      `The brief. ${worker.id} runs ${model}: change no model`
    )
  ];
  const child = {
    launcher: LAUNCHER,
    worker: worker.id,
    session_id: worker.session_id,
    attempt,
    worktree: worker.worktree,
    branch,
    base,
    model,
    effort: asked.effort,
    brief: brief.path,
    started_at: at,
    stopped_at: null
  };
  updateState(
    dir,
    (s) => {
      lose(s);
      const w = workersOf(s).find((x) => x.id === worker.id);
      Object.assign(w, {
        status: "assigned",
        unit: id,
        clear: null,
        assigned_at: at
      });
      const e = s.units[id];
      e.status = "running";
      e.run_dir = unit.run_dir ?? unitRunDir(dir, id);
      e.started_at = at;
      e.ended_at = null;
      e.reason = null;
      e.attempts = attempt;
      e.child = child;
    },
    env
  );
  return {
    unit: id,
    status: "running",
    launcher: LAUNCHER,
    worker: worker.id,
    held,
    child,
    open: childCommands(id, child),
    calls,
    lost: [...gone, ...(left ? [left] : [])],
    detached,
    narrowed: narrowed
      ? `The unit asked for ${asked.model}, above or not comparable with the orchestrator's ${top}: the worker got ${model}`
      : null,
    then: `On a refused call: child refused ${id} --call message --reason '<error>' --permission-mode <mode>`
  };
}

// ---------------------------------------------------------------------------
// After the unit
// ---------------------------------------------------------------------------

/** The Desktop child of a unit and the worker that holds it. */
function heldBy(state, id, entry) {
  const child = entry?.child;
  if (!child)
    throw new OrchestrateError(`Unit ${id} has no child: start it first`);
  if (child.launcher !== LAUNCHER)
    throw new OrchestrateError(
      `The child of unit ${id} was started by the ${child.launcher} launcher, not the desktop one`
    );
  const worker = workersOf(state).find((w) => w.id === child.worker) ?? null;
  return { child, worker: worker?.unit === id ? worker : null };
}

/** Whether a unit is recorded as finished, so its worker may be cleared. */
function finished(entry) {
  if (entry.status === "running") return false;
  // The owner may still answer the refused merge in the worker's session.
  if (
    entry.status === "awaiting-human" &&
    entry.recovery?.case === "merge-denied"
  )
    return false;
  if (entry.status === "pending" && HOLD_CASES.includes(entry.recovery?.case))
    return false;
  return true;
}

/**
 * `child release <unit>`: the clear of the worker of a unit recorded as
 * finished. A unit still running, or paused, keeps its worker.
 */
export function releaseWorker(options, env = process.env) {
  const id = stringOption(options.unit);
  const { dir, state, entry } = loadUnit(options, id, "release");
  const { worker } = heldBy(state, id, entry);
  if (!worker)
    throw new OrchestrateError(`No worker holds unit ${id} any more`);
  if (!finished(entry))
    throw new OrchestrateError(
      `Unit ${id} is ${entry.status}${entry.recovery?.case ? ` (${entry.recovery.case})` : ""}: its worker ${worker.id} is cleared only once the unit is recorded as finished`
    );
  const at = now(env).toISOString();
  updateState(
    dir,
    (s) => {
      const w = workersOf(s).find((x) => x.id === worker.id);
      w.clear = { status: "asked", at, reason: null };
    },
    env
  );
  return {
    unit: id,
    worker: worker.id,
    calls: [
      call(
        "clear",
        { session_id: worker.session_id },
        "Refused while the session is busy, pinned, open on screen, has a queued message, or serves Remote Control"
      )
    ],
    then: `child cleared ${id}, or child refused ${id} --call clear --reason '<error>'`
  };
}

/** `child cleared <unit>`: the worker of the unit is free again. */
export function clearedWorker(options, env = process.env) {
  const id = stringOption(options.unit);
  const { dir, state, entry } = loadUnit(options, id, "cleared");
  const { worker } = heldBy(state, id, entry);
  if (!worker)
    throw new OrchestrateError(`No worker holds unit ${id} any more`);
  if (!finished(entry))
    throw new OrchestrateError(
      `Unit ${id} is not recorded as finished: its worker ${worker.id} stays assigned`
    );
  const at = now(env).toISOString();
  updateState(
    dir,
    (s) => {
      const w = workersOf(s).find((x) => x.id === worker.id);
      Object.assign(w, {
        status: "free",
        unit: null,
        clear: null,
        freed_at: at
      });
    },
    env
  );
  return { unit: id, worker: worker.id, status: "free" };
}

/**
 * A call of the pool was refused. A refused clear leaves the worker out of
 * the pool until `child release` tries again. A refused message loses the worker and frees the unit, which launch.mjs then starts as a
 * background child. Returns `{ worker, call, reason, unit_freed }`.
 */
export function refusedCall(options, env = process.env) {
  const id = stringOption(options.unit);
  const which = stringOption(options.call);
  if (!REFUSABLE_CALLS.includes(which))
    throw new OrchestrateError(
      `--call must be one of ${REFUSABLE_CALLS.join(", ")}`,
      2
    );
  const reason = stringOption(options.reason)?.trim();
  if (!reason)
    throw new OrchestrateError("child refused needs --reason <text>", 2);
  const { dir, state, entry } = loadUnit(options, id, "refused");
  const { child, worker } = heldBy(state, id, entry);
  if (!worker)
    throw new OrchestrateError(`No worker holds unit ${id} any more`);
  const at = now(env).toISOString();
  if (which === "clear") {
    updateState(
      dir,
      (s) => {
        const w = workersOf(s).find((x) => x.id === worker.id);
        w.clear = { status: "refused", at, reason };
      },
      env
    );
    return {
      unit: id,
      worker: worker.id,
      call: which,
      reason,
      unit_freed: false
    };
  }
  if (entry.status !== "running" || entry.child.started_at !== child.started_at)
    throw new OrchestrateError(`Unit ${id} is not waiting on its assignment`);
  updateState(
    dir,
    (s) => {
      const w = workersOf(s).find((x) => x.id === worker.id);
      Object.assign(w, {
        status: "lost",
        unit: null,
        reason: `refused ${which}: ${reason}`,
        lost_at: at
      });
      const e = s.units[id];
      // The brief never reached a child: the next one keeps its attempt.
      e.attempts = Math.max(0, child.attempt - 1);
      e.status = "pending";
      e.started_at = null;
      e.child = null;
    },
    env
  );
  return { unit: id, worker: worker.id, call: which, reason, unit_freed: true };
}

// ---------------------------------------------------------------------------
// state, stop, open
// ---------------------------------------------------------------------------

/** What the worker of a unit is doing: working, needs-permission, idle or gone. */
export function desktopState(options, env = process.env) {
  const id = stringOption(options.unit);
  const { state, entry } = loadUnit(options, id, "state");
  const { child } = heldBy(state, id, entry);
  const list = listSessions(env);
  const session = findSession(list, { sessionId: child.session_id });
  return {
    unit: id,
    state: mapState(session),
    worker: child.worker,
    session_id: child.session_id,
    attempt: child.attempt,
    cli: session
      ? { state: session.state ?? null, status: session.status ?? null }
      : null
  };
}

/**
 * Stop the worker of a unit: a message that tells it to stop. A Desktop
 * session is not stopped by a script; it keeps its worktree and unit.
 */
export function desktopStop(options, env = process.env) {
  const id = stringOption(options.unit);
  const { dir, state, entry } = loadUnit(options, id, "stop");
  const { child } = heldBy(state, id, entry);
  const at = now(env).toISOString();
  updateState(
    dir,
    (s) => {
      if (s.units[id]?.child?.started_at === child.started_at)
        s.units[id].child.stopped_at = at;
    },
    env
  );
  return {
    unit: id,
    worker: child.worker,
    calls: [
      call(
        "message",
        {
          to: child.session_id,
          message:
            "Stop now: start no new step, leave the worktree as it is, and end your turn."
        },
        "The orchestrator stops this unit"
      )
    ]
  };
}

/** The command that opens the worker of a unit in Desktop. */
export function desktopOpen(options) {
  const id = stringOption(options.unit);
  const { state, entry } = loadUnit(options, id, "open");
  const { child } = heldBy(state, id, entry);
  return {
    unit: id,
    worker: child.worker,
    session_id: child.session_id,
    worktree: slash(child.worktree),
    command: openCommand(child.session_id)
  };
}

// ---------------------------------------------------------------------------
// End of the run
// ---------------------------------------------------------------------------

/** The uncommitted files of a worktree; a missing one has none. */
function uncommitted(worktree) {
  if (!existsSync(worktree)) return [];
  const res = spawnSync("git", ["status", "--porcelain"], {
    cwd: worktree,
    encoding: "utf8",
    windowsHide: true
  });
  if (res.status !== 0) return ["(git status failed)"];
  return res.stdout.split("\n").filter((l) => l.trim() !== "");
}

/**
 * `child archive`: the archive calls of the workers at the end of the run.
 * A worker with uncommitted files, or that still holds a running unit, is
 * kept and listed with the reason.
 */
export function archiveWorkers(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const running = Object.entries(state.units)
    .filter(([, e]) => e.status === "running")
    .map(([id]) => id);
  if (running.length > 0)
    throw new OrchestrateError(
      `Units still running (${running.join(", ")}): archive the workers at the end of the run`
    );
  const kept = [];
  const archived = [];
  for (const w of workersOf(state)) {
    if (w.status === "archived") continue;
    const files = uncommitted(w.worktree);
    if (files.length > 0)
      kept.push({
        worker: w.id,
        reason: `${files.length} uncommitted file(s) in ${slash(w.worktree)}`
      });
    else archived.push(w);
  }
  const at = now(env).toISOString();
  if (archived.length > 0)
    updateState(
      dir,
      (s) => {
        for (const w of workersOf(s))
          if (archived.some((a) => a.id === w.id))
            Object.assign(w, {
              status: "archived",
              unit: null,
              archived_at: at
            });
      },
      env
    );
  return {
    archived: archived.map((w) => w.id),
    kept,
    calls: archived.map((w) =>
      call("archive", { session_id: w.session_id }, `Worker ${w.id}`)
    )
  };
}
