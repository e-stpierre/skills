// esp-orchestrate limits: a usage limit that stops the children, and the
// critical stops only the owner can lift.
//
// Usage limit. A child cut by a usage limit ends its transcript on the limit
// message, which often says when the limit resets ("resets 3pm
// (Europe/Paris)", "resets Dec 23, 9am", or the older "usage limit
// reached|<epoch seconds>"). limitFromTranscript reads that message and gives
// the reset time from the moment it was written, in the time zone it names: a
// reset hour already past that day is the next day. The wait reports it as a
// `usage-limit` event; `record --case usage-limit --until <time>` holds every
// start (schedule.mjs) until then, and the wait returns a `limit-reset` event
// once the time passed. The units it stopped are pending with `resume`, and
// no recovery was counted for them (recover.mjs). With no reset time, the
// limit holds until `limit clear`, after any message of the owner (D9).
//
// Critical stop. Billing, an expired login, a missing secret: the owner only
// can fix it. `critical add` records { id CS-<n>, cause, units, needs, action,
// check } in orchestrate.json `critical_stops`, and prints the push for the
// owner. `needs` says which other units the cause holds: `ci` (billing of the
// CI: the units whose pull request runs checks), `github` (the units that
// push), `all`, or `none` (the named units only). A unit that does not need
// what is missing keeps running. The wait runs the `check` command every
// minute until it passes, then returns a `critical-cleared` event;
// `critical clear` lifts the stop and sends its units again.

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { appendDecision, now } from "../../runs.mjs";
import { runDirOf, stringOption } from "../ship/state.mjs";
import { findSessionTranscript } from "../transcript.mjs";
import { childKey, childLabel } from "./claude-cli.mjs";
import { REPO_KINDS } from "./graph.mjs";
import { LANDED } from "./next.mjs";
import {
  OrchestrateError,
  readGraph,
  readState,
  updateState
} from "./state.mjs";
import { refreshBlocked } from "./units.mjs";

// ---------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec"
];

/** The zone of this machine, the default of a message that names none. */
export const localZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

/** A valid IANA zone name, or null. */
export function zoneOf(name) {
  if (!name) return null;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: name
    }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The wall clock of `ms` in `timeZone`. */
function wallOf(ms, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short"
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value])
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS.indexOf(String(parts.weekday).slice(0, 3).toLowerCase())
  };
}

/** How far `timeZone` is ahead of UTC at `ms`, in milliseconds. */
function offsetAt(ms, timeZone) {
  const w = wallOf(ms, timeZone);
  const wall = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The instant of a wall clock time in `timeZone` (days may overflow). */
export function zonedTime({ year, month, day, hour, minute }, timeZone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const first = wall - offsetAt(wall, timeZone);
  // A second pass gets the offset right across a daylight saving change.
  return wall - offsetAt(first, timeZone);
}

// ---------------------------------------------------------------------------
// Limit messages
// ---------------------------------------------------------------------------

/** Words of a usage limit message, as Claude Code writes them. */
const LIMIT_TEXT =
  /\b(?:usage|session|weekly|daily|5-hour|hourly)\s+limit\b|\blimit (?:reached|hit)\b|\b(?:hit|reached) your (?:[\w-]+ )?limit\b/i;
/** The older form: the reset time in epoch seconds after a pipe. */
const EPOCH = /\blimit reached\s*\|\s*(\d{9,11})\b/i;
const RESET = new RegExp(
  [
    "\\breset(?:s)?(?:\\s+at)?\\s+",
    "(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\\.?,?\\s+)?",
    "(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(?:at\\s+)?)?",
    "(\\d{1,2})(?::(\\d{2}))?\\s*([ap])?\\.?m?\\.?",
    "(?:\\s*\\(([^)]+)\\))?"
  ].join(""),
  "i"
);

/**
 * The usage limit in a message: { until, zone } (until: an ISO time, or null
 * when the message gives no reset), or null when it is not a limit message.
 * `at` is when the message was written: a reset at an hour already past that
 * day is the next day, a weekday or a date already past is the next one.
 * `timeZone` is used when the message names none.
 */
export function parseLimitMessage(text, { at, timeZone } = {}) {
  const value = String(text ?? "");
  const epoch = EPOCH.exec(value);
  if (epoch)
    return {
      until: new Date(Number(epoch[1]) * 1000).toISOString(),
      zone: null
    };
  if (!LIMIT_TEXT.test(value)) return null;
  const m = RESET.exec(value);
  const written = new Date(at ?? Date.now()).getTime();
  if (!m || Number.isNaN(written)) return { until: null, zone: null };
  const [, weekday, month, date, rawHour, rawMinute, half, named] = m;
  let hour = Number(rawHour);
  const minute = Number(rawMinute ?? 0);
  if (half) {
    if (hour < 1 || hour > 12) return { until: null, zone: null };
    hour = (hour % 12) + (half.toLowerCase() === "p" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return { until: null, zone: null };
  const zone = zoneOf(named?.trim()) ?? zoneOf(timeZone) ?? localZone();
  const now = wallOf(written, zone);
  const time = (wall) => zonedTime({ ...wall, hour, minute }, zone);
  let until;
  if (month) {
    const wall = {
      year: now.year,
      month: MONTHS.indexOf(month.toLowerCase()) + 1,
      day: Number(date)
    };
    until = time(wall);
    if (until <= written) until = time({ ...wall, year: wall.year + 1 });
  } else {
    let ahead = weekday
      ? (WEEKDAYS.indexOf(weekday.toLowerCase()) - now.weekday + 7) % 7
      : 0;
    until = time({ ...now, day: now.day + ahead });
    while (until <= written) {
      ahead += weekday ? 7 : 1;
      until = time({ ...now, day: now.day + ahead });
    }
  }
  return { until: new Date(until).toISOString(), zone };
}

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

/** The end of a transcript read for a limit message, in bytes. */
const TAIL_BYTES = 256 * 1024;
/** The longest unmarked entry read as a limit message, in characters. */
const MESSAGE_MAX = 300;

function tailOf(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    // The first line of a cut read is torn.
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The text of a transcript entry. */
function textOf(entry) {
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/**
 * The usage limit that stopped a session: { until, at, text } from the last
 * assistant entry of its transcript (or a system entry after it), or null when
 * the session did not end on a limit. `since`: an entry written before it is
 * not of this child (a Desktop worker keeps one transcript for many units).
 */
export function limitFromTranscript(path, { since, timeZone } = {}) {
  if (!path || !existsSync(path)) return null;
  const entries = [];
  for (const line of tailOf(path).split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A line cut while it was written is not an entry.
    }
  }
  const from = Date.parse(since ?? "");
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!["assistant", "system"].includes(entry?.type)) continue;
    const at = Date.parse(entry.timestamp ?? "");
    if (!Number.isNaN(from) && !Number.isNaN(at) && at < from) return null;
    const text = textOf(entry);
    // A limit message is short, or marked as an error of the API: a long
    // answer that talks about usage limits is not one.
    const marked =
      entry.isApiErrorMessage === true ||
      entry.message?.model === "<synthetic>" ||
      text.length <= MESSAGE_MAX;
    const limit = marked
      ? parseLimitMessage(text, {
          at: Number.isNaN(at) ? undefined : at,
          timeZone
        })
      : null;
    if (limit)
      return {
        until: limit.until,
        at: Number.isNaN(at) ? null : new Date(at).toISOString(),
        text: text.replace(/\s+/g, " ").trim().slice(0, 200)
      };
    // The session went on after anything a system entry said.
    if (entry.type === "assistant") return null;
  }
  return null;
}

/** The usage limit that stopped a child, read from its session transcript. */
export function childLimit(child, env = process.env) {
  if (!child?.session_id) return null;
  const path = findSessionTranscript(child.session_id, {
    projectDir: child.worktree ?? process.cwd(),
    env
  });
  return limitFromTranscript(path, {
    since: child.started_at,
    timeZone: env.ESP_TIME_ZONE
  });
}

/** The wait event of a child stopped by a usage limit. */
export function limitDraft(unit, child, limit) {
  const until = limit.until ? ` --until ${limit.until}` : "";
  return {
    key: `limit:${unit.id}:${childKey(child)}:${limit.at ?? limit.until ?? "?"}`,
    type: "usage-limit",
    unit: unit.id,
    text: `The child ${childLabel(child)} stopped on a usage limit${limit.until ? ` that resets at ${limit.until}` : " with no reset time"}. Start nothing. Next: record --unit ${unit.id} --case usage-limit${until}`
  };
}

/** The units a usage limit stopped: pending, and to resume after it. */
export const limitedUnits = (state) =>
  Object.entries(state.units ?? {})
    .filter(
      ([, e]) => e?.recovery?.case === "usage-limit" && e.status === "pending"
    )
    .map(([id]) => id);

/** The wait event of a usage limit whose reset passed, or null. */
export function limitResetDraft(state, at) {
  const until = state.usage_limit?.until;
  if (!until || Date.parse(until) > at.getTime()) return null;
  const units = limitedUnits(state);
  return {
    key: `limit-reset:${until}`,
    type: "limit-reset",
    unit: null,
    text: `The usage limit reset at ${until}: ${units.length > 0 ? `${units.join(", ")} resume, with no recovery counted` : "the stopped units can resume"}. Next: schedule`
  };
}

/** limit clear: lift a usage limit, as after a message of the owner (D9). */
function limitClear(options, env) {
  const dir = runDirOf(options);
  return updateState(
    dir,
    (s) => {
      const was = s.usage_limit ?? null;
      s.usage_limit = null;
      return { cleared: was !== null, was, resume: limitedUnits(s) };
    },
    env
  );
}

/** limit clear. */
export function cmdLimit(args, options, env = process.env) {
  if (args[0] !== "clear")
    throw new OrchestrateError("limit needs a command: clear", 2);
  return limitClear(options, env);
}

// ---------------------------------------------------------------------------
// Critical stops
// ---------------------------------------------------------------------------

/** What each cause holds by default, beside the units it names. */
export const CAUSES = {
  // The CI cannot run: billing or a spending limit of the CI
  billing: "ci",
  // An expired login of gh or of the CI: nothing can push
  login: "github",
  // A missing secret: the units that use it
  secret: "none",
  other: "none"
};
export const NEEDS = ["none", "ci", "github", "all"];
export const CRITICAL_COMMANDS = ["add", "list", "clear"];
/** How long one run of a check command may take, in milliseconds. */
export const CHECK_TIMEOUT_MS = 60_000;

const STOP_ID = /^CS-([1-9]\d*)$/;

/** True when the unit pushes to GitHub. */
export const pushes = (unit) => REPO_KINDS.includes(unit.kind);

/** True when the pull request of the unit runs CI checks. */
export const needsCi = (unit) =>
  pushes(unit) && unit.settings?.checks !== "none-expected";

/** True when a stop holds the unit. */
export function holds(stop, unit) {
  if (stop.status !== "open") return false;
  if (stop.units.includes(unit.id)) return true;
  if (stop.needs === "all") return true;
  if (stop.needs === "github") return pushes(unit);
  if (stop.needs === "ci") return needsCi(unit);
  return false;
}

export const openStops = (state) =>
  (state.critical_stops ?? []).filter((s) => s.status === "open");

/** The first open stop that holds a unit, or null. */
export const criticalHoldOf = (state, unit) =>
  openStops(state).find((stop) => holds(stop, unit)) ?? null;

const listOf = (value) => [
  ...new Set(
    [value ?? []]
      .flat()
      .flatMap((v) => String(v).split(","))
      .map((v) => v.trim())
      .filter(Boolean)
  )
];

/** The push of a critical stop: its units, what the owner does, the check. */
export function pushText(stop, held = []) {
  const others = held.filter((id) => !stop.units.includes(id));
  return [
    `Critical stop ${stop.id} (${stop.cause}): ${stop.units.join(", ")} cannot go on.`,
    `The owner must: ${stop.action}.`,
    others.length > 0 ? `Also held: ${others.join(", ")}.` : null,
    stop.check
      ? `The run checks it with: ${stop.check.command}`
      : "Tell the orchestrator once it is done."
  ]
    .filter(Boolean)
    .join(" ");
}

function heldBy(stop, graph, state) {
  return (graph?.units ?? [])
    .filter((u) => !LANDED.has(state.units[u.id]?.status) && holds(stop, u))
    .map((u) => u.id);
}

/**
 * critical add --units <id> --action <text> [--cause <cause>] [--needs
 * <needs>] [--check <command>] [--cwd <dir>].
 */
function criticalAdd(options, env) {
  const dir = runDirOf(options);
  const units = listOf(options.units);
  if (units.length === 0)
    throw new OrchestrateError("critical add needs --units <id>", 2);
  const action = stringOption(options.action)?.trim();
  if (!action)
    throw new OrchestrateError(
      "critical add needs --action <what the owner must do>",
      2
    );
  const cause = stringOption(options.cause) ?? "other";
  if (!(cause in CAUSES))
    throw new OrchestrateError(
      `--cause must be one of ${Object.keys(CAUSES).join(", ")}`,
      2
    );
  const needs = stringOption(options.needs) ?? CAUSES[cause];
  if (!NEEDS.includes(needs))
    throw new OrchestrateError(`--needs must be one of ${NEEDS.join(", ")}`, 2);
  const command = stringOption(options.check)?.trim() || null;
  const graph = readGraph(dir);
  const known = new Set((graph?.units ?? []).map((u) => u.id));
  const unknown = units.filter((id) => !known.has(id));
  if (unknown.length > 0)
    throw new OrchestrateError(`Unknown unit: ${unknown.join(", ")}`);

  const stop = updateState(
    dir,
    (s) => {
      const stops = (s.critical_stops ??= []);
      const n = Math.max(
        0,
        ...stops.map((x) => Number(STOP_ID.exec(x.id)?.[1] ?? 0))
      );
      const added = {
        id: `CS-${n + 1}`,
        cause,
        units,
        needs,
        action,
        check: command
          ? { command, cwd: stringOption(options.cwd) ?? s.project_dir ?? null }
          : null,
        status: "open",
        at: now(env).toISOString(),
        cleared_at: null,
        cleared_by: null
      };
      stops.push(added);
      return added;
    },
    env
  );
  const held = heldBy(stop, graph, readState(dir));
  appendDecision(
    dir,
    {
      phase: "run",
      source: "policy",
      risk: "high",
      decision: `Critical stop ${stop.id} (${cause}) on ${units.join(", ")}: push the owner`,
      rationale: action,
      refs: units
    },
    env
  );
  return { ...stop, held, push: pushText(stop, held) };
}

/**
 * critical clear <id> [--by <who>]: lift a stop, and send again its units
 * that wait for the owner on a critical case. No recovery is counted.
 */
function criticalClear(id, options, env) {
  if (!STOP_ID.test(id ?? ""))
    throw new OrchestrateError("critical clear needs a stop ID (CS-<n>)", 2);
  const dir = runDirOf(options);
  const graph = readGraph(dir);
  return updateState(
    dir,
    (s) => {
      const stop = (s.critical_stops ?? []).find((x) => x.id === id);
      if (!stop) throw new OrchestrateError(`Unknown critical stop: ${id}`);
      if (stop.status !== "open")
        return { id, status: stop.status, resumed: [] };
      const at = now(env).toISOString();
      Object.assign(stop, {
        status: "cleared",
        cleared_at: at,
        cleared_by: stringOption(options.by) ?? "orchestrator"
      });
      const resumed = [];
      for (const unit of stop.units) {
        const entry = s.units[unit];
        if (entry?.status !== "awaiting-human") continue;
        if (entry.recovery?.case !== "critical") continue;
        // Another open stop still holds it.
        const u = graph?.units.find((x) => x.id === unit);
        if (u && criticalHoldOf(s, u)) continue;
        Object.assign(entry, {
          status: "pending",
          reason: null,
          question: null,
          ended_at: null,
          resume: true,
          recovery: null
        });
        resumed.push(unit);
      }
      if (graph) refreshBlocked(s, graph, at);
      return { id, status: "cleared", resumed };
    },
    env
  );
}

/** critical add | list | clear <id>. */
export function cmdCritical(args, options, env = process.env) {
  const [sub, id] = args;
  if (!CRITICAL_COMMANDS.includes(sub))
    throw new OrchestrateError(
      `critical needs a command: ${CRITICAL_COMMANDS.join(", ")}`,
      2
    );
  if (sub === "add") return criticalAdd(options, env);
  if (sub === "clear") return criticalClear(id, options, env);
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  return {
    stops: (state.critical_stops ?? []).map((stop) => ({
      ...stop,
      held: heldBy(stop, graph, state)
    }))
  };
}

/** Run a check command once: { ok, output }. */
export function runCheck({ command, cwd }, env = process.env) {
  const res = spawnSync(command, {
    shell: true,
    cwd: cwd && existsSync(cwd) ? cwd : undefined,
    env,
    encoding: "utf8",
    timeout: CHECK_TIMEOUT_MS,
    windowsHide: true
  });
  return {
    ok: res.status === 0 && !res.error,
    output: String(res.error?.message ?? res.stderr ?? res.stdout ?? "").trim()
  };
}

/**
 * The wait source of critical stops: runs the check command of each open
 * stop, and returns a `critical-cleared` event once it passes. A check that
 * fails is the expected state, not a failure of the source.
 * `watch.checks` remembers the stops whose check passed.
 */
export function criticalSource({ dir, io, watch }) {
  const state = readState(dir);
  const passed = (watch.checks ??= {});
  const drafts = [];
  for (const stop of openStops(state)) {
    if (!stop.check?.command || passed[stop.id]) continue;
    const result = io.runCheck(stop.check);
    if (!result?.ok) continue;
    passed[stop.id] = true;
    drafts.push({
      key: `critical-cleared:${stop.id}:${stop.at}`,
      type: "critical-cleared",
      unit: stop.units[0] ?? null,
      text: `${stop.id} (${stop.cause}) passed its check (${stop.check.command}). Next: critical clear ${stop.id}, which sends ${stop.units.join(", ")} again`
    });
  }
  for (const id of Object.keys(passed))
    if (!openStops(state).some((s) => s.id === id)) delete passed[id];
  return { drafts };
}
