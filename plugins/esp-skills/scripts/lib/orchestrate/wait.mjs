// esp-orchestrate wait: sleep with no model, and exit on the first thing that
// matters, so the orchestrator session wakes once per event.
//
// The orchestrator runs `wait` as a background command and ends its turn. The
// wait reads three kinds of sources, each on its own clock:
//
// - local files, every 5 seconds: the report of a running unit (reports/, or
//   the ship.json of an ended esp-ship run), a new or raised-again queue item,
//   a check or await-pr wait whose wait-for.mjs state ended, and a usage limit
//   whose reset time passed
// - session states, every 30 seconds: a child whose transcript ends on a usage
//   limit (limits.mjs), a child (background or Desktop worker) that is gone
//   without a report, or blocked on a permission prompt, and any child whose
//   transcript and run directory did not change for orchestrate.quiet_minutes
// - GitHub, every 60 seconds, and only for the units that wait on it: a unit
//   with a pull request and no running child, whose pull request was merged or
//   closed
// - checks, every 60 seconds: the check command of each open critical stop,
//   until it passes (limits.mjs)
//
// Each event is saved in events.jsonl (events.mjs) before it is printed, and
// stays unhandled until `events done <id>`: a new wait returns the unhandled
// events, and what happened while no wait ran, at once, so killing a wait
// loses nothing. Later events less than 10 seconds apart come out together. A failed check is counted and tried again at its
// next turn; it never ends the wait, and the fifth failure in a row is an
// event. event-wait.json names the wait that owns the run: a new wait takes it
// over, and the older one exits at its next turn without printing an event.
// With no event, the wait prints one heartbeat line after --timeout-minutes
// (110 by default, under the 2-hour limit of background commands).

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../lock.mjs";
import { replaceFile } from "../replace-file.mjs";
import { configOf, readJson, runDirOf } from "../ship/state.mjs";
import { findSessionTranscript } from "../transcript.mjs";
import {
  childKey,
  childLabel,
  findSession,
  listSessions,
  mapState
} from "./claude-cli.mjs";
import { ghJson } from "./epic.mjs";
import { renderEvents, saveEvents, short, unhandledOf } from "./events.mjs";
import {
  childLimit,
  criticalSource,
  limitDraft,
  limitResetDraft,
  runCheck
} from "./limits.mjs";
import {
  ACTIVE,
  deferredUnits,
  isAtWork,
  LANDED,
  unitRunDir
} from "./units.mjs";
import { ORCHESTRATOR, readQueue } from "./queue.mjs";
import { reportOf } from "./report.mjs";
import { OrchestrateError, readGraph, readState } from "./state.mjs";

/** How often each kind of source is read, in milliseconds. */
export const INTERVALS = {
  local: 5_000,
  sessions: 30_000,
  github: 60_000,
  checks: 60_000
};
/** Events less than this apart come out together. */
export const BATCH_MS = 10_000;
/** A batch never holds its first event longer than this. */
export const BATCH_MAX_MS = 60_000;
export const DEFAULT_TIMEOUT_MINUTES = 110;
/** Background commands stop after 2 hours: a wait ends before. */
export const MAX_TIMEOUT_MINUTES = 119;
export const DEFAULT_QUIET_MINUTES = 45;
/** Failures in a row of one source before they become an event. */
export const FAILING_AFTER = 5;
const SOURCES = ["local", "sessions", "github", "checks"];
/** Files read under a run directory to know when it last changed. */
const WALK_MAX = 2000;

export const watchPath = (dir) => join(dir, "event-wait.json");

const iso = (ms) => new Date(ms).toISOString();

function readJsonOrNull(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return readJson(path);
  } catch {
    return null;
  }
}

function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** The newest change under a directory, a few levels deep. */
export function latestChange(path, depth = 3) {
  let latest = 0;
  let seen = 0;
  const walk = (dir, level) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > WALK_MAX) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) walk(full, level + 1);
      } else latest = Math.max(latest, mtimeOf(full));
    }
  };
  if (existsSync(path)) {
    latest = mtimeOf(path);
    walk(path, 1);
  }
  return latest;
}

/** The newest change of a session transcript, its subagents included. */
export function transcriptChange(child, env = process.env) {
  if (!child?.session_id) return 0;
  const path = findSessionTranscript(child.session_id, {
    projectDir: child.worktree ?? process.cwd(),
    env
  });
  if (!path) return 0;
  return Math.max(
    mtimeOf(path),
    latestChange(join(path.replace(/\.jsonl$/, ""), "subagents"), 1)
  );
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function runOf(dir) {
  const state = readState(dir);
  const graph = readGraph(dir);
  return { state, graph, units: graph?.units ?? [] };
}

const shipDirOf = (dir, unit, entry) =>
  entry?.run_dir ?? unit.run_dir ?? unitRunDir(dir, unit.id);

/**
 * The report of the current child of a running unit, or null: a report of an
 * older attempt, or one written before the unit last started, is not its.
 */
export function currentReport(dir, unit, entry, state) {
  const attempt = entry?.child?.attempt ?? entry?.attempts ?? null;
  const report = reportOf(dir, unit, state, attempt);
  if (!report) return null;
  if (attempt !== null && Number.isInteger(report.attempt))
    if (report.attempt < attempt) return null;
  const started = Date.parse(entry?.started_at ?? "");
  if (!Number.isNaN(started)) {
    const written =
      report.source === "ship.json"
        ? mtimeOf(join(shipDirOf(dir, unit, entry), "ship.json"))
        : Date.parse(report.at ?? "");
    if (!Number.isNaN(written) && written < started) return null;
  }
  return report;
}

function reportDraft(unit, report, attempt) {
  const where = report.result
    ? ` (result: ${report.result})`
    : report.pr
      ? ` (${report.pr})`
      : "";
  const key =
    report.source === "ship.json"
      ? `report:${unit.id}:${attempt ?? 0}:ship:${report.status}`
      : `report:${unit.id}:${report.attempt ?? 0}:${report.at ?? ""}`;
  return {
    key,
    type: "report",
    unit: unit.id,
    text: `${report.status}${where}: ${short(report.summary, 250)}${report.source === "ship.json" ? " [from ship.json]" : ""}. Next: record --unit ${unit.id}`
  };
}

/** Reports, queue items, ended waits and a usage limit that reset. */
export function localSource({ dir, now }) {
  const { state, units } = runOf(dir);
  const drafts = [];
  for (const unit of units) {
    const entry = state.units[unit.id];
    if (entry?.status !== "running") continue;
    const report = currentReport(dir, unit, entry, state);
    if (report)
      drafts.push(
        reportDraft(unit, report, entry.child?.attempt ?? entry.attempts)
      );
  }
  for (const item of readQueue(dir)) {
    if (!["open", "waiting"].includes(item.status)) continue;
    if (item.unit === ORCHESTRATOR) continue;
    const blocks = item.blocks?.length
      ? `, blocks ${item.blocks.join(", ")}`
      : "";
    drafts.push({
      key: `queue:${item.id}:${item.count ?? 0}`,
      type: "queue",
      unit: item.unit,
      text: `${item.id} ${item.kind}${item.count > 1 ? ` (raised ${item.count} times)` : ""}${blocks}: ${short(item.title, 200)}`
    });
  }
  for (const [id, wait] of Object.entries(state.waits ?? {})) {
    if (wait?.status !== "started") continue;
    const file = readJsonOrNull(wait.state_file);
    if (!file?.ended_at) continue;
    drafts.push({
      key: `wait:${id}:${file.ended_at}`,
      type: "wait-done",
      unit: id,
      text: `The ${wait.kind} wait ended ${file.status}. Next: wait record ${id} --result ${wait.state_file}`
    });
  }
  const reset = limitResetDraft(state, now());
  if (reset) drafts.push(reset);
  return { drafts };
}

/**
 * Children gone without a report, blocked on a permission prompt, or quiet.
 * `watch.children` remembers what each child was doing at the last turn.
 */
export function sessionSource({ dir, now, watch, quietMinutes, io }) {
  const { state, units } = runOf(dir);
  const running = units
    .map((unit) => ({ unit, entry: state.units[unit.id] }))
    .filter(({ entry }) => entry?.status === "running" && entry.child);
  const children = (watch.children ??= {});
  for (const id of Object.keys(children))
    if (!running.some(({ unit }) => unit.id === id)) delete children[id];
  const deferred = deferredUnits(state);
  if (running.length === 0 && deferred.length === 0) return { drafts: [] };
  const list = io.listSessions();
  const at = now().getTime();
  const drafts = [];
  for (const id of deferred) {
    const child = state.units[id].child;
    if (!isAtWork(child, list))
      drafts.push({
        key: `tidy:${id}:${childKey(child)}`,
        type: "report",
        unit: id,
        text: `The child ${childLabel(child)} of the merged unit ended. Next: record --unit ${id}, which tidies its worktree`
      });
  }
  for (const { unit, entry } of running) {
    const child = entry.child;
    const label = childLabel(child);
    const key = childKey(child);
    let memo = children[unit.id];
    if (memo?.child !== key) memo = children[unit.id] = { child: key };
    // A Desktop worker has no child ID: it is found by its session ID.
    const live = mapState(
      findSession(
        list,
        child.launcher === "background"
          ? { id: child.id, sessionId: child.session_id }
          : { sessionId: child.session_id }
      )
    );
    const before = memo.state ?? null;
    memo.state = live;
    // A child cut by a usage limit is neither dead nor quiet: it waits.
    const limit = io.limitOf(child);
    if (limit) {
      drafts.push(limitDraft(unit, child, limit));
      continue;
    }
    if (live === "gone") {
      if (!currentReport(dir, unit, entry, state))
        drafts.push({
          key: `gone:${unit.id}:${key}`,
          type: "child-gone",
          unit: unit.id,
          text: `The child ${label} (attempt ${child.attempt ?? "?"}) ended without a report. Next: record --unit ${unit.id} --case died`
        });
      continue;
    }
    if (live === "needs-permission") {
      if (before !== "needs-permission" || !memo.permission_since)
        memo.permission_since = iso(at);
      drafts.push({
        key: `permission:${unit.id}:${key}:${memo.permission_since}`,
        type: "permission",
        unit: unit.id,
        text: `The child ${label} waits on a permission prompt. Ask the owner to answer it in that session (child open ${unit.id})`
      });
      continue;
    }
    const started = Date.parse(child.started_at ?? entry.started_at ?? "");
    const last = Math.max(
      Number.isNaN(started) ? 0 : started,
      io.transcriptChange(child),
      latestChange(shipDirOf(dir, unit, entry))
    );
    if (last > 0 && at - last >= quietMinutes * 60_000)
      drafts.push({
        key: `quiet:${unit.id}:${key}:${iso(last)}`,
        type: "quiet",
        unit: unit.id,
        text: `The child ${label} changed nothing for ${Math.floor((at - last) / 60_000)} minutes (since ${iso(last)}). Next: record --unit ${unit.id} --case quiet`
      });
  }
  return { drafts };
}

/** The units that wait on GitHub: a pull request, and no child or wait running. */
export function githubUnits(state, units) {
  return units.filter((unit) => {
    const entry = state.units[unit.id];
    return (
      Boolean(entry?.pr) &&
      !LANDED.has(entry.status) &&
      !ACTIVE.has(entry.status)
    );
  });
}

/** Pull requests merged or closed while their unit waits. */
export function githubSource({ dir, io }) {
  const { state, units } = runOf(dir);
  const drafts = [];
  const failures = [];
  for (const unit of githubUnits(state, units)) {
    const pr = state.units[unit.id].pr;
    let pull;
    try {
      pull = io.gh(["pr", "view", pr, "--json", "url,state,mergeCommit"]);
    } catch (err) {
      failures.push(err);
      continue;
    }
    const prState = String(pull?.state ?? "").toUpperCase();
    if (prState === "MERGED")
      drafts.push({
        key: `pr:${unit.id}:${pr}:MERGED`,
        type: "pr-merged",
        unit: unit.id,
        text: `${pr} was merged. Next: ${unit.kind === "release" ? `unit retry ${unit.id}: the release goes on` : `record --unit ${unit.id}`}`
      });
    else if (prState === "CLOSED")
      drafts.push({
        key: `pr:${unit.id}:${pr}:CLOSED`,
        type: "pr-closed",
        unit: unit.id,
        text: `${pr} was closed without a merge`
      });
  }
  return { drafts, failures };
}

export const DEFAULT_SOURCES = {
  local: localSource,
  sessions: sessionSource,
  github: githubSource,
  checks: criticalSource
};

// ---------------------------------------------------------------------------
// The wait that owns the run
// ---------------------------------------------------------------------------

/** Take the run over: a new token in event-wait.json. Keeps what it watched. */
export function claimWait(dir, { token, at, deadline }) {
  const path = watchPath(dir);
  return withLock(path, () => {
    const previous = readJsonOrNull(path) ?? {};
    const watch = {
      token,
      pid: process.pid,
      started_at: iso(at),
      deadline: iso(deadline),
      ended_at: null,
      replaced: previous.token ?? null,
      children: previous.children ?? {},
      failures: previous.failures ?? {}
    };
    replaceFile(path, `${JSON.stringify(watch, null, 2)}\n`);
    return watch;
  });
}

const owns = (dir, token) => readJsonOrNull(watchPath(dir))?.token === token;

/** Save what the wait watched, while it still owns the run. */
function saveWatch(dir, watch) {
  const path = watchPath(dir);
  return withLock(path, () => {
    if (readJsonOrNull(path)?.token !== watch.token) return false;
    replaceFile(path, `${JSON.stringify(watch, null, 2)}\n`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

/**
 * Wait for events. Returns `{ status, events, text }`: status `events` (saved
 * and unhandled events, printed), `heartbeat` (nothing before the timeout) or
 * `replaced` (a newer wait took the run over). `opts` injects the clock
 * (`now`, `sleep`), the `intervals`, the `sources` and their `io`
 * (`listSessions`, `gh`, `transcriptChange`), for tests.
 */
export async function waitForEvents(dir, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());
  const sleep =
    opts.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const intervals = { ...INTERVALS, ...opts.intervals };
  const batchMs = opts.batchMs ?? BATCH_MS;
  const sources = { ...DEFAULT_SOURCES, ...opts.sources };
  const io = {
    listSessions: () => listSessions(env),
    gh: (args) => ghJson(args, env),
    transcriptChange: (child) => transcriptChange(child, env),
    limitOf: (child) => childLimit(child, env),
    runCheck: (check) => runCheck(check, env),
    ...opts.io
  };
  const timeoutMinutes = opts.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;

  const state = readState(dir);
  let quietMinutes = DEFAULT_QUIET_MINUTES;
  try {
    quietMinutes =
      configOf(state.config_snapshot).orchestrate?.quiet_minutes ??
      DEFAULT_QUIET_MINUTES;
  } catch {
    // An unreadable snapshot keeps the default.
  }
  quietMinutes = opts.quietMinutes ?? quietMinutes;

  const startedAt = now().getTime();
  const deadline = startedAt + timeoutMinutes * 60_000;
  const token =
    opts.token ??
    `${process.pid}-${startedAt}-${Math.random().toString(36).slice(2, 10)}`;
  const watch = claimWait(dir, { token, at: startedAt, deadline });
  const due = Object.fromEntries(SOURCES.map((s) => [s, 0]));

  /** Read the sources that are due, save their events, return the new ones. */
  const pass = (at) => {
    const drafts = [];
    for (const name of SOURCES) {
      if (at < due[name]) continue;
      due[name] = at + intervals[name];
      let failures;
      try {
        const out = sources[name]({
          dir,
          env,
          now: () => new Date(at),
          watch,
          quietMinutes,
          io
        });
        drafts.push(...(out?.drafts ?? []));
        failures = out?.failures ?? [];
      } catch (err) {
        failures = [err];
      }
      if (failures.length === 0) {
        delete watch.failures[name];
        continue;
      }
      const streak = (watch.failures[name] ??= { count: 0, since: iso(at) });
      streak.count += 1;
      streak.last = short(failures[0]?.message ?? failures[0], 300);
      if (streak.count === FAILING_AFTER)
        drafts.push({
          key: `failing:${name}:${streak.since}`,
          type: "check-failing",
          unit: null,
          text: `Reading the ${name} sources failed ${streak.count} times in a row since ${streak.since}: ${streak.last}`
        });
    }
    if (!saveWatch(dir, watch)) return null;
    return saveEvents(dir, drafts, new Date(at));
  };

  const finish = (status, extra = {}) => {
    if (owns(dir, token)) {
      watch.ended_at = iso(now().getTime());
      saveWatch(dir, watch);
    }
    return { status, ...extra };
  };
  const replaced = () =>
    finish("replaced", {
      events: [],
      text: "Replaced by a newer wait of this run: nothing to handle here"
    });
  const report = () => {
    const events = unhandledOf(dir);
    return finish("events", { events, text: renderEvents(events) });
  };

  const waiting = unhandledOf(dir).length > 0;
  let saved = pass(startedAt);
  if (saved === null) return replaced();
  // Events no session handled yet, and those that happened while no wait
  // ran, come out at once.
  if (waiting || saved.length > 0) return report();
  let first = null;
  let last = null;

  for (;;) {
    const at = now().getTime();
    if (last !== null && (at - last >= batchMs || at - first >= BATCH_MAX_MS))
      return report();
    if (last === null && at >= deadline)
      return finish("heartbeat", {
        events: [],
        text: `Heartbeat: no event in ${Math.round((at - startedAt) / 60_000)} minutes. Run wait again`
      });
    const wake = Math.min(
      ...SOURCES.map((s) => due[s]),
      last === null ? deadline : last + batchMs
    );
    await sleep(Math.max(0, wake - at));
    if (!owns(dir, token)) return replaced();
    const tick = now().getTime();
    saved = pass(tick);
    if (saved === null) return replaced();
    if (saved.length > 0) {
      first ??= tick;
      last = tick;
    }
  }
}

/** `--timeout-minutes`: a positive number of minutes, under 2 hours. */
export function timeoutOf(raw) {
  if (raw === undefined) return DEFAULT_TIMEOUT_MINUTES;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new OrchestrateError("--timeout-minutes must be a number above 0", 2);
  if (value > MAX_TIMEOUT_MINUTES)
    throw new OrchestrateError(
      `--timeout-minutes must be at most ${MAX_TIMEOUT_MINUTES}: background commands stop after 2 hours`,
      2
    );
  return value;
}

/** `wait` with no unit: the events of the run, or a heartbeat. */
export async function cmdWaitEvents(options, env = process.env, opts = {}) {
  const dir = runDirOf(options);
  const timeoutMinutes = timeoutOf(options["timeout-minutes"]);
  const result = await waitForEvents(dir, { ...opts, env, timeoutMinutes });
  return result.text;
}
