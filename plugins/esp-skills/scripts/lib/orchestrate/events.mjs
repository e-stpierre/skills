// esp-orchestrate events: what happened in a run, saved before the session
// hears of it.
//
// events.jsonl holds one event per line: { id, at, type, unit, text, key,
// handled, handled_at }. `wait` (wait.mjs) saves each event before it prints
// it, and an event stays unhandled until `events done <id>`, so a wait that was
// killed, or a session that restarted, loses nothing: the next wait returns
// the unhandled events at once. `key` names the fact behind an event (a report
// of one attempt, a queue item at one update, a child gone), and a fact saved
// once is never saved again, whatever wait finds it. Every change reads and
// rewrites the file under its lock.
//
// Event types: report, queue, child-gone, permission, quiet, wait-done,
// pr-merged, pr-closed, usage-limit, limit-reset, critical-cleared and
// check-failing.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../lock.mjs";
import { replaceFile } from "../replace-file.mjs";
import { now } from "../../runs.mjs";
import { runDirOf } from "../ship/state.mjs";
import { OrchestrateError, readState } from "./state.mjs";

export const EVENT_TYPES = [
  "report",
  "queue",
  "child-gone",
  "permission",
  "quiet",
  "wait-done",
  "pr-merged",
  "pr-closed",
  "usage-limit",
  "limit-reset",
  "critical-cleared",
  "check-failing"
];
export const EVENTS_COMMANDS = ["list", "done"];
/** The text of one event, so its output stays well under 1,500 characters. */
export const TEXT_MAX = 400;
/** Events printed by one wait; the rest are counted. */
export const PRINT_MAX = 10;

const EVENT_ID = /^EV-([1-9]\d*)$/;

export const eventsPath = (dir) => join(dir, "events.jsonl");

/** One line of at most `max` characters. */
export function short(value, max = TEXT_MAX) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** Every event, in the order they were saved. A torn line is skipped. */
export function readEvents(dir) {
  const path = eventsPath(dir);
  if (!existsSync(path)) return [];
  const events = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === "object") events.push(event);
    } catch {
      // A line cut by a crash is not an event.
    }
  }
  return events;
}

/** The events nobody marked done yet. */
export const unhandledOf = (dir) => readEvents(dir).filter((e) => !e.handled);

const numberOf = (event) => Number(EVENT_ID.exec(event.id ?? "")?.[1] ?? 0);

/**
 * Save the drafts ({ key, type, unit, text }) whose key was never saved, each
 * with a new EV-<n>. Returns the events saved now.
 */
export function saveEvents(dir, drafts, at = now()) {
  if (drafts.length === 0) return [];
  const path = eventsPath(dir);
  return withLock(path, () => {
    const events = readEvents(dir);
    const keys = new Set(events.map((e) => e.key).filter(Boolean));
    let next = Math.max(0, ...events.map(numberOf));
    const saved = [];
    for (const draft of drafts) {
      if (!draft?.key || keys.has(draft.key)) continue;
      keys.add(draft.key);
      saved.push({
        id: `EV-${++next}`,
        at: new Date(draft.at ?? at).toISOString(),
        type: draft.type,
        unit: draft.unit ?? null,
        text: short(draft.text),
        key: draft.key,
        handled: false,
        handled_at: null
      });
    }
    if (saved.length > 0)
      appendFileSync(path, saved.map((e) => `${JSON.stringify(e)}\n`).join(""));
    return saved;
  });
}

/** IDs from arguments: `EV-3 EV-4`, or `EV-3,EV-4`. */
export function eventIds(values) {
  const ids = values
    .flatMap((v) => String(v).split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  for (const id of ids)
    if (!EVENT_ID.test(id))
      throw new OrchestrateError(`Not an event ID: ${id} (expected EV-<n>)`, 2);
  return [...new Set(ids)];
}

/**
 * Mark events handled. An unknown ID is refused before anything is written;
 * an event already handled stays as it was.
 */
export function markDone(dir, ids, at = now()) {
  const path = eventsPath(dir);
  return withLock(path, () => {
    const events = readEvents(dir);
    const known = new Set(events.map((e) => e.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0)
      throw new OrchestrateError(`Unknown event: ${unknown.join(", ")}`);
    const done = [];
    const already = [];
    for (const event of events) {
      if (!ids.includes(event.id)) continue;
      if (event.handled) already.push(event.id);
      else {
        event.handled = true;
        event.handled_at = at.toISOString();
        done.push(event.id);
      }
    }
    if (done.length > 0)
      replaceFile(path, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    return { done, already };
  });
}

/** One event in one line. */
export const eventLine = (e) =>
  `${e.id} ${e.type}${e.unit ? ` ${e.unit}` : ""}: ${short(e.text)}`;

/**
 * What a wait prints for its events: a count, one line per event (at most
 * PRINT_MAX), and the command that marks them handled.
 */
export function renderEvents(events) {
  const shown = events.slice(0, PRINT_MAX);
  const left = events.length - shown.length;
  return [
    `${events.length} event(s) to handle:`,
    ...shown.map(eventLine),
    ...(left > 0 ? [`... and ${left} more: events list`] : []),
    `Once handled: events done ${shown.map((e) => e.id).join(" ")}`
  ].join("\n");
}

/** `events list` (the unhandled events) and `events done <id>...`. */
export function cmdEvents(args, options, env = process.env) {
  const [sub, ...rest] = args;
  if (!EVENTS_COMMANDS.includes(sub))
    throw new OrchestrateError(
      `events needs a command: ${EVENTS_COMMANDS.join(", ")}`,
      2
    );
  const dir = runDirOf(options);
  readState(dir);
  if (sub === "list") {
    const events = unhandledOf(dir);
    return {
      count: events.length,
      events: events.map(({ id, at, type, unit, text }) => ({
        id,
        at,
        type,
        unit,
        text
      }))
    };
  }
  const ids = eventIds(rest);
  if (ids.length === 0)
    throw new OrchestrateError("events done needs an event ID (EV-<n>)", 2);
  const result = markDone(dir, ids, now(env));
  return { ...result, left: unhandledOf(dir).length };
}
