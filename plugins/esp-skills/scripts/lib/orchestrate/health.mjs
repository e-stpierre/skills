// Whether the orchestrators of the running runs still work, for a scheduled
// check that alerts the owner. It starts nothing: a stalled run is resumed by
// the owner, with the command it prints.
//
// A run is:
//
// - `ok` while its session works, or sleeps on a live wait
// - `stalled` when a tool call of its session is pending for over
//   PENDING_CALL_MINUTES: a prompt in the app likely holds it
// - `stalled` when its session is gone, waits on a permission prompt, or is
//   idle with no wait to wake it, and nothing happened for --stale-minutes
// - `abandoned` when it stalled over ABANDONED_DAYS ago: no alert any more
// - `unknown` when the sessions cannot be listed and no wait is live
//
// health.json of a run holds the stall already reported, so each stall is
// `new` once.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../config.mjs";
import { indexRuns, now } from "../../runs.mjs";
import { isAlive } from "../codex.mjs";
import { replaceFile } from "../replace-file.mjs";
import { DEFAULT_RUNS_ROOT, readRunsRoots } from "../roots.mjs";
import { findSessionTranscript, pendingToolCall } from "../transcript.mjs";
import { projectDirOf, readJson } from "../ship/state.mjs";
import {
  findSession,
  listSessions,
  mapState,
  openCommand
} from "./claude-cli.mjs";
import { runLockPath } from "./resume.mjs";
import { OrchestrateError, readState } from "./state.mjs";
import { quoteArg } from "./units.mjs";
import { watchPath } from "./wait.mjs";

export const DEFAULT_STALE_MINUTES = 15;
/** No call of an orchestrator takes this long: its waits run in the background. */
export const PENDING_CALL_MINUTES = 10;
/** A run stalled for longer was left on purpose. */
export const ABANDONED_DAYS = 7;
export const healthPath = (dir) => join(dir, "health.json");

function readOrNull(path) {
  try {
    return existsSync(path) ? readJson(path) : null;
  } catch {
    return null;
  }
}

/** Whether a wait still runs and will wake the session. */
const waitLives = (watch, at, alive) =>
  Boolean(watch?.pid) &&
  !watch.ended_at &&
  Date.parse(watch.deadline ?? "") >= at &&
  alive(watch.pid);

const REASONS = {
  gone: "its orchestrator session is gone",
  "needs-permission": "its orchestrator waits on a permission prompt",
  idle: "its orchestrator is idle and no wait will wake it",
  unlocked: "no orchestrator session holds it"
};

/** The health of one run: { status, reason, since, session_id }. */
function healthOf(dir, { at, staleMs, sessions, alive, env }) {
  const state = readState(dir);
  const watch = readOrNull(watchPath(dir));
  const lock = readOrNull(runLockPath(dir));
  const session = lock?.session_id ?? null;
  const times = [
    state.updated_at,
    lock?.renewed_at,
    watch?.started_at,
    watch?.ended_at
  ]
    .map((t) => Date.parse(t ?? ""))
    .filter((t) => !Number.isNaN(t));
  const last = times.length > 0 ? Math.max(...times) : null;
  const since = last === null ? null : new Date(last).toISOString();
  const out = { since, session_id: session };
  const sleeping = waitLives(watch, at, alive);
  if (session && sessions.list === null)
    return sleeping
      ? { ...out, status: "ok", reason: null }
      : {
          ...out,
          status: "unknown",
          reason: `the sessions cannot be listed: ${sessions.error}`
        };
  const live = session
    ? mapState(findSession(sessions.list, { sessionId: session }))
    : "unlocked";
  const pending =
    session && live !== "gone"
      ? pendingToolCall(
          findSessionTranscript(session, {
            projectDir: state.project_dir ?? process.cwd(),
            env
          })
        )
      : null;
  if (pending && at - Date.parse(pending.at) > PENDING_CALL_MINUTES * 60_000)
    return {
      ...out,
      since: pending.at,
      status: "stalled",
      reason: `its ${pending.name} call is pending since ${pending.at}, likely on a prompt to answer in the app`,
      open: openCommand(session)
    };
  const fine = !(live in REASONS) || (live === "idle" && sleeping);
  if (fine || (last !== null && at - last < staleMs))
    return { ...out, status: "ok", reason: null };
  const left = last !== null && at - last > ABANDONED_DAYS * 86_400_000;
  return {
    ...out,
    status: left ? "abandoned" : "stalled",
    reason: REASONS[live]
  };
}

function staleMsOf(raw) {
  const minutes = raw === undefined ? DEFAULT_STALE_MINUTES : Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0)
    throw new OrchestrateError("--stale-minutes must be a number from 0", 2);
  return minutes * 60_000;
}

/**
 * `health [--stale-minutes <n>]`: every running esp-orchestrate run under the
 * runs root of every repository, with `new: true` on a stall reported for the
 * first time.
 */
export function cmdHealth(options, env = process.env, opts = {}) {
  const staleMs = staleMsOf(options["stale-minutes"]);
  const projectDir = projectDirOf(options, null);
  const { config } = loadConfig({ projectDir });
  const roots = readRunsRoots(
    [config.runs?.root ?? DEFAULT_RUNS_ROOT],
    projectDir
  );
  const found = indexRuns(roots, {
    workflow: "esp-orchestrate",
    status: "running"
  }).runs;
  const sessions = { list: null, error: null };
  if (found.length > 0)
    try {
      sessions.list = (opts.listSessions ?? (() => listSessions(env)))();
    } catch (err) {
      sessions.error = err.message;
    }
  const at = now(env).getTime();
  const alive = opts.alive ?? isAlive;
  const runs = found.map((run) => {
    const out = {
      id: run.id,
      title: run.title,
      repo: run.repo,
      run_dir: run.path
    };
    let health;
    try {
      health = healthOf(run.path, { at, staleMs, sessions, alive, env });
    } catch (err) {
      return { ...out, status: "unknown", reason: err.message, new: false };
    }
    const path = healthPath(run.path);
    if (health.status === "ok") rmSync(path, { force: true });
    if (health.status !== "stalled") return { ...out, ...health, new: false };
    const key = `${health.reason} since ${health.since}`;
    const fresh = readOrNull(path)?.stall !== key;
    if (fresh)
      replaceFile(
        path,
        `${JSON.stringify({ stall: key, reported_at: new Date(at).toISOString() }, null, 2)}\n`
      );
    return {
      ...out,
      ...health,
      new: fresh,
      resume: `/esp-skills:esp-orchestrate --resume --run-dir ${quoteArg(run.path.replace(/\\/g, "/"))}`
    };
  });
  const count = (status) => runs.filter((r) => r.status === status).length;
  return {
    roots,
    ok: count("ok"),
    stalled: count("stalled"),
    abandoned: count("abandoned"),
    unknown: count("unknown"),
    runs
  };
}
