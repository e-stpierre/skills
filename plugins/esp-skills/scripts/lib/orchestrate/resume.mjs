// esp-orchestrate resume: a new session continues a run after a crash, a
// reboot or a closed app, and one orchestrator owns a run and an epic.
//
// `resume --session-id <id>` first takes the locks of the session: the run
// lock (<run-dir>/orchestrator-lock.json) and, for the graph of an epic, the
// epic lock (<runs.root>/.locks/epic-<slug>.json), which the ralph loop checks
// too. A lock names the session that holds it. A lock of another session that
// is still alive is refused; one whose session is gone is taken over. With
// {repo} in runs.root, a live epic lock in the old ~/.esp-skills/runs refuses
// the epic too; nothing is written there.
//
// Then it compares the saved state with the live sessions, the run
// directories and GitHub, and corrects the state of an orchestrator session's
// graph:
//
// - a running unit whose child is alive is kept as it is
// - a running unit whose child is gone and left a report (reports/, or the
//   ship.json of an ended esp-ship run) stays running: `record` reads it
// - else its pull request is read on GitHub: a merged one lands the unit
// - else the unit is pending again, to be started with `child start`: its
//   child runs `esp-ship --resume` when its esp-ship run exists, `--pr <url>`
//   when only its open pull request does, else starts the unit anew. A restart
//   after a crash of the run counts no recovery: the child did not fail
// - a unit that waits on its pull request (no child) lands when it merged
// - a unit awaiting a human goes again (the owner resolved its blocker): a
//   wait restarts, any other unit is pending for child start, with
//   `esp-ship --resume` when its run exists. One that an open critical stop
//   holds stays: `critical clear` sends it again
// - the workers of the Desktop pool whose session is gone are lost
// - started waits restart with their state file; the usage limit and the
//   critical stops are kept
//
// A dead child is never assumed to have failed, and nothing is changed for a
// unit whose facts cannot be read (the session list or GitHub failed): it is
// listed as unknown. A unit that lands here is housekept like one that
// `record` lands (units.mjs).

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../../config.mjs";
import { appendDecision, now } from "../../runs.mjs";
import { withLock } from "../lock.mjs";
import { replaceFile } from "../replace-file.mjs";
import { DEFAULT_RUNS_ROOT, hasRepo, oldRunsRoot } from "../roots.mjs";
import {
  configOf,
  projectDirOf,
  readJson,
  runDirOf,
  stringOption
} from "../ship/state.mjs";
import { findSession, listSessions, mapState } from "./claude-cli.mjs";
import { epicRunsRoot, epicSlug, ghJson } from "./epic.mjs";
import { topoOrder } from "./graph.mjs";
import { startedRun } from "./launch-background.mjs";
import { workersOf } from "./launch-desktop.mjs";
import { criticalHoldOf, openStops } from "./limits.mjs";
import { ownVersion } from "./plugin-version.mjs";
import { REPEATED } from "./recover.mjs";
import {
  newUnitEntry,
  OrchestrateError,
  readGraph,
  readState,
  updateState
} from "./state.mjs";
import {
  ACTIVE,
  housekeepUnit,
  isWaitUnit,
  LANDED,
  refreshBlocked,
  unitRunDir
} from "./units.mjs";
import { currentReport } from "./wait.mjs";

export const LOCK_COMMANDS = ["take", "show", "release"];
/** Kinds whose work lands as a pull request of their own on GitHub. */
const PULL_KINDS = ["ship", "adopt", "await-pr", "plan", "fix"];
const PULL_FIELDS = "url,state,headRefName,mergeCommit";

export const runLockPath = (dir) => join(dir, "orchestrator-lock.json");
export const epicLockPath = (runsRoot, slug) =>
  join(runsRoot, ".locks", `epic-${slug}.json`);

function readJsonOrNull(path) {
  if (!existsSync(path)) return null;
  try {
    return readJson(path);
  } catch {
    return null;
  }
}

/** The sessions the CLI lists, or null with the reason when it cannot tell. */
function sessionsOf(io) {
  try {
    return { list: io.listSessions(), error: null };
  } catch (err) {
    return { list: null, error: err.message ?? String(err) };
  }
}

/** The state of a session in a list: working, needs-permission, idle or gone. */
const sessionState = (list, ids) => mapState(findSession(list, ids));

function sessionIdOf(options) {
  const id = stringOption(options["session-id"])?.trim();
  if (!id)
    throw new OrchestrateError(
      "Needs --session-id <id>: the session of this orchestrator, which the lock names",
      2
    );
  return id;
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

/** The locks of a run: the run lock, and the epic lock for an epic graph. */
export function locksOf(dir, state, graph) {
  const locks = [{ scope: "run", path: runLockPath(dir) }];
  const epic = graph?.epic;
  if (epic?.slug) {
    const config = configOf(state.config_snapshot);
    locks.push({
      scope: "epic",
      path: epicLockOf(config, {
        index: epic.index,
        slug: epic.slug,
        projectDir: projectDirOf({}, state)
      }),
      old: oldEpicLockOf(config, epic.slug),
      epic: epic.slug
    });
  }
  return locks;
}

/** The lock of an epic, the same for `lock take` and `lock --epic`. */
const epicLockOf = (config, { index, slug, projectDir }) =>
  epicLockPath(epicRunsRoot(config, index, projectDir), slug);

/**
 * The lock of an epic in the old `~/.esp-skills/runs`, which a run started
 * before {repo} may hold, or null when the runs root has no {repo}. It is only
 * read, never written.
 */
const oldEpicLockOf = (config, slug) =>
  hasRepo(config.runs?.root ?? DEFAULT_RUNS_ROOT)
    ? epicLockPath(oldRunsRoot(), slug)
    : null;

/**
 * The gone session that `held` (the lock at `path`) names, or null when it
 * names none or `sessionId`. An error when another session holds it and is
 * alive, or when the sessions cannot be listed.
 */
function goneHolder(held, path, scope, { sessionId, list, listError }) {
  if (!held?.session_id || held.session_id === sessionId) return null;
  const holder = `session ${held.session_id}${held.run_dir ? ` (run ${held.run_dir})` : ""}, since ${held.taken_at ?? "?"}`;
  if (list === null)
    throw new OrchestrateError(
      `The ${scope} lock ${path} is held by ${holder}, and the sessions cannot be listed to know whether it is gone: ${listError}`
    );
  const live = sessionState(list, { sessionId: held.session_id });
  if (live !== "gone")
    throw new OrchestrateError(
      `The ${scope} lock ${path} is held by ${holder}, which is ${live}: one orchestrator per ${scope}. Continue in that session, or stop it first`
    );
  return held.session_id;
}

/**
 * Take one lock for `sessionId`. The same session renews it; another session
 * that is alive keeps it (an error); a gone one loses it. `list` is the
 * session list, or null when it could not be read: then only the holder, or a
 * lock with no holder, can be taken. The lock in the old location
 * (`lock.old`) refuses it by the same rules.
 */
export function takeLock(lock, { sessionId, dir, at, list, listError }) {
  mkdirSync(dirname(lock.path), { recursive: true });
  return withLock(lock.path, () => {
    const by = { sessionId, list, listError };
    if (lock.old)
      goneHolder(readJsonOrNull(lock.old), lock.old, lock.scope, by);
    const held = readJsonOrNull(lock.path);
    const tookOver = goneHolder(held, lock.path, lock.scope, by);
    const same = held?.session_id === sessionId;
    const out = {
      scope: lock.scope,
      session_id: sessionId,
      run_dir: dir,
      ...(lock.epic ? { epic: lock.epic } : {}),
      taken_at: same ? (held.taken_at ?? at) : at,
      renewed_at: at,
      took_over: tookOver ?? (same ? (held.took_over ?? null) : null)
    };
    replaceFile(lock.path, `${JSON.stringify(out, null, 2)}\n`);
    return { ...out, path: lock.path, taken_over: tookOver };
  });
}

/** Take every lock of the run, or none: a refused one releases those taken. */
export function takeLocks(
  dir,
  state,
  graph,
  { sessionId, at, list, listError }
) {
  const taken = [];
  try {
    for (const lock of locksOf(dir, state, graph)) {
      const held = readJsonOrNull(lock.path);
      const out = takeLock(lock, { sessionId, dir, at, list, listError });
      taken.push({ lock, before: held, out });
    }
  } catch (err) {
    for (const { lock, before } of taken.reverse())
      withLock(lock.path, () =>
        before
          ? replaceFile(lock.path, `${JSON.stringify(before, null, 2)}\n`)
          : rmSync(lock.path, { force: true })
      );
    throw err;
  }
  return taken.map(({ out }) => out);
}

/** Release the locks of the run that `sessionId` holds. */
function releaseLocks(dir, state, graph, sessionId) {
  const released = [];
  for (const lock of locksOf(dir, state, graph))
    withLock(lock.path, () => {
      const held = readJsonOrNull(lock.path);
      if (held?.session_id !== sessionId) return;
      rmSync(lock.path, { force: true });
      released.push(lock.scope);
    });
  return released;
}

/** `lock take|show|release`: the locks of the run and of its epic. */
export function cmdLock(args, options, env = process.env, opts = {}) {
  const [sub] = args;
  if (!LOCK_COMMANDS.includes(sub))
    throw new OrchestrateError(
      `lock needs a command: ${LOCK_COMMANDS.join(", ")}`,
      2
    );
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  if (sub === "show")
    return {
      locks: locksOf(dir, state, graph).map((lock) => ({
        scope: lock.scope,
        path: lock.path,
        held: readJsonOrNull(lock.path)
      }))
    };
  const sessionId = sessionIdOf(options);
  if (sub === "release")
    return { released: releaseLocks(dir, state, graph, sessionId) };
  const io = ioOf(env, opts);
  const { list, error } = sessionsOf(io);
  return {
    locks: takeLocks(dir, state, graph, {
      sessionId,
      at: now(env).toISOString(),
      list,
      listError: error
    })
  };
}

/**
 * `lock --epic <index>`: whether an orchestrator holds the epic, for a loop
 * that must not start beside it. The lock is the one `lock take` writes
 * (`<runs.root>/.locks/epic-<slug>.json`, the runs root of the config of
 * `--project-dir`, default the repository of the working directory, with
 * {repo} the repository of the index). With {repo}, the lock in the old
 * `~/.esp-skills/runs` counts too: a run started before holds that one. Exit 1
 * while a live session holds it, and when the sessions cannot be listed (the
 * safe side); a lock whose session is gone is stale, exit 0.
 */
export function cmdLockEpic(options, env = process.env, opts = {}) {
  const index = stringOption(options.epic);
  if (!index) throw new OrchestrateError("lock --epic needs an index path", 2);
  const projectDir = projectDirOf(options, null);
  const conf = loadConfig({ projectDir }).config;
  const slug = epicSlug(index);
  const locks = [
    epicLockOf(conf, { index, slug, projectDir }),
    oldEpicLockOf(conf, slug)
  ]
    .filter(Boolean)
    .map((path) => ({ path, held: readJsonOrNull(path) }));
  const outOf = ({ path, held }) => ({
    epic: slug,
    held: false,
    session_id: held?.session_id ?? null,
    run_dir: held?.run_dir ?? null,
    taken_at: held?.taken_at ?? null,
    path
  });
  const taken = locks.filter((l) => l.held?.session_id);
  if (taken.length === 0) return { output: outOf(locks[0]), exitCode: 0 };
  const { list, error } = sessionsOf(ioOf(env, opts));
  if (list === null)
    return {
      output: {
        ...outOf(taken[0]),
        held: true,
        reason: `the sessions cannot be listed, so the lock of session ${taken[0].held.session_id} counts as held: ${error}`
      },
      exitCode: 1
    };
  const live = taken.find(
    (l) => sessionState(list, { sessionId: l.held.session_id }) !== "gone"
  );
  if (!live)
    return { output: { ...outOf(taken[0]), stale: true }, exitCode: 0 };
  return { output: { ...outOf(live), held: true }, exitCode: 1 };
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

function ioOf(env, opts) {
  return {
    listSessions: () => listSessions(env),
    gh: (args) => ghJson(args, env),
    ...opts.io
  };
}

const shipDirOf = (dir, unit, entry) =>
  entry?.run_dir ?? unit.run_dir ?? unitRunDir(dir, unit.id);

/** Whether a unit's work is a pull request of its own (a fix on a borrowed branch is not). */
const ownsPull = (unit) =>
  PULL_KINDS.includes(unit.kind) &&
  !(unit.kind === "fix" && unit.settings?.branch);

/**
 * The pull request of a unit on GitHub: by its URL (the entry, ship.json or
 * the unit), else by its branch. Null when it has none.
 */
function pullOf(unit, entry, ship, io) {
  const pr = entry?.pr ?? ship?.pr ?? unit.pr ?? null;
  const branch =
    unit.settings?.branch ?? ship?.branch ?? entry?.child?.branch ?? null;
  const target = pr ?? branch;
  if (!target) return null;
  const args = ["pr", "view", target];
  if (unit.repo) args.push("--repo", unit.repo);
  args.push("--json", PULL_FIELDS);
  let pull;
  try {
    pull = io.gh(args);
  } catch (err) {
    if (!pr && /no pull requests? found/i.test(err.message)) return null;
    throw err;
  }
  if (!pr && pull?.headRefName && pull.headRefName !== branch) return null;
  return pull ?? null;
}

const pullState = (pull) => String(pull?.state ?? "").toUpperCase();

/**
 * What became of the child of a running unit: `kept` (alive), `record` (gone,
 * with a report), `merged` (gone, its pull request merged), `restart` (gone)
 * or `unknown`. `restart.how`: resume (its esp-ship run exists), pr (only its
 * open pull request does) or start.
 */
function childFate({ dir, state, unit, entry, list, listError, io }) {
  const child = entry.child ?? null;
  if (child) {
    if (list === null)
      return {
        fate: "unknown",
        reason: `the sessions cannot be listed: ${listError}`
      };
    const live = sessionState(list, {
      id: child.launcher === "desktop" ? undefined : child.id,
      sessionId: child.session_id
    });
    if (live !== "gone") return { fate: "kept", state: live };
  }
  const report = currentReport(dir, unit, entry, state);
  if (report)
    return {
      fate: "record",
      status: report.status,
      source: report.source ?? "report"
    };
  const shipDir = shipDirOf(dir, unit, entry);
  const ship = readJsonOrNull(join(shipDir, "ship.json"));
  let pull = null;
  if (ownsPull(unit))
    try {
      pull = pullOf(unit, entry, ship, io);
    } catch (err) {
      return {
        fate: "unknown",
        reason: `GitHub cannot be read: ${err.message}`
      };
    }
  if (pullState(pull) === "MERGED") return { fate: "merged", pull };
  const open = pullState(pull) === "OPEN" ? pull.url : null;
  const resume = startedRun(unit, dir);
  const how = resume ? "resume" : open && unit.kind === "ship" ? "pr" : "start";
  return { fate: "restart", how, pr: open, run_dir: shipDir };
}

// ---------------------------------------------------------------------------
// resume
// ---------------------------------------------------------------------------

const restartCommand = (id) => `child start ${id} --permission-mode <mode>`;

/**
 * Resume the graph of an orchestrator session (see the header). Returns what
 * was kept, restarted, landed and left to record, with the locks taken.
 */
export function resumeSession(
  dir,
  { sessionId, env = process.env, io: given } = {}
) {
  const io = ioOf(env, { io: given });
  const state = readState(dir);
  const graph = readGraph(dir);
  const at = now(env).toISOString();
  const { list, error: listError } = sessionsOf(io);
  const locks = takeLocks(dir, state, graph, {
    sessionId,
    at,
    list,
    listError
  });

  const kept = [];
  const record = [];
  const merged = [];
  const restart = [];
  const unknown = [];
  const fates = new Map();
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  for (const id of topoOrder(graph)) {
    const unit = byId.get(id);
    const entry = state.units[id] ?? newUnitEntry();
    if (isWaitUnit(unit, entry)) continue;
    let fate = null;
    if (entry.status === "running")
      fate = childFate({ dir, state, unit, entry, list, listError, io });
    else if (
      entry.pr &&
      ownsPull(unit) &&
      !LANDED.has(entry.status) &&
      !ACTIVE.has(entry.status)
    ) {
      // A unit that waits on its pull request, with no child.
      try {
        const pull = pullOf(unit, entry, null, io);
        if (pullState(pull) === "MERGED") fate = { fate: "merged", pull };
      } catch (err) {
        fate = {
          fate: "unknown",
          reason: `GitHub cannot be read: ${err.message}`
        };
      }
    }
    if (!fate) continue;
    fates.set(id, fate);
    if (fate.fate === "kept") kept.push({ unit: id, state: fate.state });
    else if (fate.fate === "record")
      record.push({
        unit: id,
        status: fate.status,
        next: `record --unit ${id}`
      });
    else if (fate.fate === "merged")
      merged.push({ unit: id, pr: fate.pull.url ?? entry.pr ?? null });
    else if (fate.fate === "restart")
      restart.push({
        unit: id,
        how: fate.how,
        pr: fate.pr,
        run_dir: fate.run_dir,
        next: restartCommand(id)
      });
    else unknown.push({ unit: id, reason: fate.reason });
  }

  const lostWorkers =
    list === null
      ? []
      : workersOf(state)
          .filter(
            (w) =>
              ["free", "assigned"].includes(w.status) &&
              sessionState(list, { sessionId: w.session_id }) === "gone"
          )
          .map((w) => w.id);

  const out = updateState(
    dir,
    (s) => {
      s.plugin_version = ownVersion();
      const restartedWaits = [];
      const resumed = [];
      for (const id of topoOrder(graph)) {
        const unit = byId.get(id);
        const entry = s.units[id];
        const wait = s.waits[id];
        if (
          entry?.status === "awaiting-human" &&
          // Only the owner sends a repeated failure again (unit retry).
          entry.recovery?.case !== REPEATED &&
          !fates.has(id) &&
          !criticalHoldOf(s, unit)
        ) {
          Object.assign(entry, {
            reason: null,
            question: null,
            ended_at: null
          });
          if (isWaitUnit(unit, entry) && wait) {
            entry.status = "waiting";
            Object.assign(wait, {
              status: "started",
              restart: true,
              ended_at: null
            });
            restartedWaits.push(id);
          } else {
            Object.assign(entry, { status: "pending", resume: true });
            resumed.push(id);
          }
          continue;
        }
        if (
          entry &&
          isWaitUnit(unit, entry) &&
          entry.status === "waiting" &&
          wait
        ) {
          wait.restart = true;
          restartedWaits.push(id);
        }
        const fate = fates.get(id);
        if (!fate || !entry) continue;
        if (fate.fate === "merged")
          Object.assign(entry, {
            status: "merged",
            pr: fate.pull.url ?? entry.pr ?? null,
            merge_commit: fate.pull.mergeCommit?.oid ?? null,
            reason: null,
            question: null,
            resume: false,
            recovery: null,
            recorded_at: at,
            ended_at: at
          });
        else if (fate.fate === "restart") {
          if (entry.child) entry.child.gone_at = at;
          Object.assign(entry, {
            status: "pending",
            pr: fate.pr,
            reason: null,
            question: null,
            resume: true,
            ended_at: null,
            restart: { how: fate.how, at }
          });
        }
      }
      for (const w of workersOf(s))
        if (lostWorkers.includes(w.id)) {
          w.status = "lost";
          w.reason = "its session is gone";
          w.lost_at = at;
        }
      refreshBlocked(s, graph, at);
      if (s.phase === "done") s.phase = "run";
      return {
        phase: s.phase,
        resumed,
        restarted_waits: restartedWaits,
        usage_limit: s.usage_limit ?? null,
        critical_stops: openStops(s).map((c) => c.id)
      };
    },
    env
  );
  for (const m of merged) {
    const housekeeping = housekeepUnit(
      dir,
      m.unit,
      { pull: fates.get(m.unit).pull },
      env
    );
    if (housekeeping) m.housekeeping = housekeeping;
  }

  appendDecision(
    dir,
    {
      phase: "run",
      source: "policy",
      risk: "low",
      decision: `Resume in session ${sessionId}: ${kept.length} child(ren) kept, ${restart.length} restarted, ${merged.length} landed, ${record.length} to record, ${unknown.length} unknown, ${out.resumed.length} awaiting a human sent again`,
      rationale:
        "A restart of the orchestrator is not a failure of its children: an alive child goes on, a gone one resumes from its esp-ship run or its pull request, with no recovery counted",
      refs: [
        ...restart.map((r) => r.unit),
        ...merged.map((r) => r.unit),
        ...out.resumed
      ]
    },
    env
  );

  return {
    phase: out.phase,
    session_id: sessionId,
    locks,
    kept,
    restart,
    merged,
    record,
    unknown,
    resumed: out.resumed,
    restarted_waits: out.restarted_waits,
    lost_workers: lostWorkers,
    usage_limit: out.usage_limit,
    critical_stops: out.critical_stops
  };
}

/**
 * `resume --session-id <id>`: the graph resumes from its live children, run
 * directories and GitHub. A run with no graph recorded has nothing to resume.
 */
export function cmdResume(options, env = process.env, opts = {}) {
  const dir = runDirOf(options);
  const state = readState(dir);
  if (!readGraph(dir) || !["run", "done"].includes(state.phase))
    throw new OrchestrateError(
      `No task graph recorded in ${dir}: nothing to resume. Record one with "intake --record", then start its units`
    );
  return resumeSession(dir, {
    sessionId: sessionIdOf(options),
    env,
    io: opts.io
  });
}
