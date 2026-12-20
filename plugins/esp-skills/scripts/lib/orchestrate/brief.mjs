// esp-orchestrate brief and outcome: the whole run in one short output, for a
// session that remembers nothing (after a compaction or a resume).
//
// Nothing is computed twice. The units that may start and those held come
// from the scheduler, the questions from the queue, the response to a stopped
// unit from its recovery, and the answers of the owner from the decisions. The
// brief counts the finished units and cuts every list at a limit, saying how
// many were left out, so it stays under BRIEF_LIMIT characters.
//
// events.jsonl holds what happened ({ at, type, unit, text }); no module writes
// it yet, so it is read when present. An event is handled when it has
// `handled: true` or is not newer than state.events_handled_at.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { now } from "../../runs.mjs";
import { configOf, runDirOf } from "../ship/state.mjs";
import { autonomyOf } from "./decide.mjs";
import { SESSION_KINDS } from "./graph.mjs";
import {
  effectiveStatuses,
  LANDED,
  resumeCommand,
  runStatus,
  stoppedDependency,
  TERMINAL
} from "./next.mjs";
import { readQueue } from "./queue.mjs";
import { openedGates, scheduleOf } from "./schedule.mjs";
import { readGraph, readState, updateState } from "./state.mjs";
import { cmdOutcome as cmdEngineOutcome } from "./units.mjs";

export const BRIEF_LIMIT = 6000;
const FIRST_CAP = 10;

/** One line of at most `max` characters. */
function short(value, max = 70) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const items = [];
  for (const line of readFileSync(path, "utf8").split("\n"))
    if (line.trim() !== "")
      try {
        items.push(JSON.parse(line));
      } catch {
        // A torn line is not an entry.
      }
  return items;
}

/** The events the session has not handled yet. */
export function unhandledEvents(dir, state) {
  const since = Date.parse(state.events_handled_at ?? "");
  return readJsonl(join(dir, "events.jsonl")).filter(
    (e) => !e.handled && (Number.isNaN(since) || !(Date.parse(e.at) <= since))
  );
}

const unitIdsOf = (graph) => graph.units.map((u) => u.id);

/** The statuses of the units, with the opened gates landed. */
function statusesOf(state, graph, opened) {
  const statuses = effectiveStatuses(state, graph);
  for (const id of opened) if (!LANDED.has(statuses[id])) statuses[id] = "done";
  return statuses;
}

/** What the response to a stopped unit asks the session to do. */
function stoppedAction(id, entry) {
  const action = entry.recovery?.action;
  const by = { fix: "fix", investigate: "investigate" }[action];
  if (by)
    return `unit add --kind ${by} --blocks ${id} (${entry.recovery.case}), then unit retry ${id}`;
  if (entry.status === "stuck")
    return `ask the owner, then unit retry ${id} --by owner`;
  if (action === "decide")
    return `queue add and decide for ${id}, then unit retry ${id}`;
  if (action === "critical-stop")
    return `push what only the owner can fix, then unit retry ${id}`;
  if (action === "ask-owner" || entry.status === "awaiting-human")
    return `ask the owner, then unit retry ${id}`;
  return `look at ${id} (${entry.status}), then unit add or unit retry`;
}

/** The facts of the brief, before any cut. */
export function briefOf(dir, state, graph, env = process.env) {
  const config = configOf(state.config_snapshot).orchestrate;
  const { autonomy, askOn } = autonomyOf(state);
  const opened = graph ? openedGates(state, graph) : new Set();
  const queue = readQueue(dir);
  const events = unhandledEvents(dir, state);
  const brief = {
    request: state.request,
    epic: graph?.epic?.title ?? null,
    phase: state.phase,
    settings: {
      mode: graph?.mode ?? "auto",
      autonomy,
      ask_on: askOn,
      max_parallel: state.settings.max_parallel,
      pool_spare: config.pool_spare,
      max_recoveries: config.max_recoveries,
      merge_policy: state.settings.merge_policy,
      usage_limit: state.usage_limit ?? null
    },
    progress: null,
    running: [],
    held: [],
    stopped: [],
    events,
    questions: queue.filter((i) => i.status === "waiting"),
    queue_counts: {},
    next: []
  };
  for (const item of queue)
    brief.queue_counts[item.status] =
      (brief.queue_counts[item.status] ?? 0) + 1;
  if (!graph) {
    brief.next.push({ action: "intake", note: "no graph recorded yet" });
    return brief;
  }

  const statuses = statusesOf(state, graph, opened);
  const counts = {};
  for (const id of unitIdsOf(graph))
    counts[statuses[id]] = (counts[statuses[id]] ?? 0) + 1;
  const schedule =
    state.phase === "run"
      ? scheduleOf(state, graph, { opened, at: now(env) })
      : null;
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  brief.progress = {
    total: graph.units.length,
    landed: graph.units.filter((u) => LANDED.has(statuses[u.id])).length,
    counts
  };
  brief.running = graph.units
    .filter((u) => ["running", "waiting"].includes(statuses[u.id]))
    .map((u) => ({
      id: u.id,
      title: u.title,
      status: statuses[u.id],
      pr: state.units[u.id]?.pr ?? null
    }));
  brief.held = schedule?.held ?? [];
  brief.waiting = schedule?.waiting.length ?? 0;
  brief.gates = schedule?.gates ?? [];
  brief.stopped = graph.units
    .filter((u) =>
      ["failed", "halted", "awaiting-human", "stuck"].includes(statuses[u.id])
    )
    .map((u) => ({
      id: u.id,
      entry: state.units[u.id] ?? {},
      status: statuses[u.id]
    }));

  const next = brief.next;
  if (state.phase !== "run")
    next.push({
      action: "approve",
      note: `the run is in phase ${state.phase}`
    });
  if (brief.questions.length > 0)
    next.push({
      action: "ask-owner",
      note: `${brief.questions.length} question(s) wait, from ${brief.questions[0].id}: ask them, then answer`
    });
  if (events.length > 0)
    next.push({
      action: "handle-events",
      note: `${events.length} event(s) not handled yet`
    });
  for (const s of brief.stopped)
    next.push({ action: "recover", note: stoppedAction(s.id, s.entry) });
  for (const u of schedule?.start ?? [])
    next.push({
      action: "start",
      note: `${u.id}${u.resume ? " (resume)" : ""} ${short(u.title, 50)}`
    });
  for (const id of brief.gates)
    next.push({
      action: "wait-owner",
      note: `gate ${id} is closed: ${short(byId.get(id)?.title, 50)}`
    });
  if (state.usage_limit)
    next.push({
      action: "wait",
      note: `usage limit${state.usage_limit.until ? ` until ${state.usage_limit.until}` : ""}`
    });
  if (
    next.length === 0 &&
    graph.units.every((u) => TERMINAL.has(statuses[u.id]))
  )
    next.push({ action: "outcome", note: "every unit is terminal" });
  else if (next.length === 0)
    next.push({ action: "wait", note: "children are running" });
  return brief;
}

/** A list cut at `cap` entries, with how many were left out. */
function listOf(title, lines, cap) {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, cap);
  const left = lines.length - shown.length;
  return [
    `${title} (${lines.length}):`,
    ...shown.map((l) => `- ${l}`),
    ...(left > 0 ? [`- ... ${left} more not shown`] : [])
  ];
}

/** The brief as text, with each list cut at `cap` entries. */
export function renderBrief(brief, cap) {
  const s = brief.settings;
  const out = [
    `# Orchestrator brief: ${short(brief.epic ?? brief.request, 100)}`,
    `Phase ${brief.phase}, mode ${s.mode}, autonomy ${s.autonomy} (ask on ${s.ask_on.join(", ")})`,
    `Settings: max_parallel ${s.max_parallel}, pool_spare ${s.pool_spare}, max_recoveries ${s.max_recoveries}, merge ${s.merge_policy}${s.usage_limit ? `, usage limit until ${s.usage_limit.until ?? "unknown"}` : ""}`
  ];
  const p = brief.progress;
  if (p) {
    const rest = Object.entries(p.counts)
      .filter(([k]) => !LANDED.has(k))
      .map(([k, n]) => `${n} ${k}`);
    out.push(
      `Progress: ${p.landed} of ${p.total} landed (not listed)${rest.length > 0 ? `; ${rest.join(", ")}` : ""}`
    );
  }
  out.push(
    ...listOf(
      "Running",
      brief.running.map(
        (u) =>
          `${u.id} ${short(u.title, 50)} [${u.status}]${u.pr ? ` ${u.pr}` : ""}`
      ),
      cap
    ),
    ...listOf(
      "Held",
      brief.held.map(
        (h) =>
          `${h.id}: ${h.reason}${h.with?.length ? ` with ${h.with.join(", ")}` : ""}${h.until ? ` until ${h.until}` : ""}`
      ),
      cap
    )
  );
  if (brief.waiting || brief.gates?.length)
    out.push(
      `Waiting on dependencies: ${brief.waiting ?? 0}; closed gates: ${brief.gates?.length ?? 0}`
    );
  out.push(
    ...listOf(
      "Stopped",
      brief.stopped.map(
        (u) =>
          `${u.id} ${u.status}: ${short(u.entry.reason, 70)}${u.entry.recovery ? ` [${u.entry.recovery.case}]` : ""}${u.entry.recoveries ? ` recoveries ${u.entry.recoveries}` : ""}`
      ),
      cap
    ),
    ...listOf(
      "Unhandled events",
      brief.events.map(
        (e) =>
          `${e.at ?? ""} ${e.type ?? "event"}${e.unit ? ` ${e.unit}` : ""}: ${short(e.text, 70)}`
      ),
      cap
    ),
    ...listOf(
      "Questions waiting for the owner",
      brief.questions.map(
        (i) =>
          `${i.id} (${i.unit}, ${i.kind}) ${short(i.title, 70)}; options ${i.options.map((o) => o.key).join("/") || "none"}, recommended ${i.recommended ?? "none"}${i.default_applied ? `, default ${i.default_applied} applied` : ""}`
      ),
      cap
    )
  );
  const q = Object.entries(brief.queue_counts)
    .filter(([k]) => k !== "waiting")
    .map(([k, n]) => `${n} ${k}`);
  if (q.length > 0) out.push(`Queue: ${q.join(", ")}`);
  out.push(
    ...listOf(
      "Next allowed actions",
      brief.next.map((n) => `${n.action}: ${n.note}`),
      cap
    )
  );
  return `${out.join("\n")}\n`;
}

/** The brief text, cut until it fits BRIEF_LIMIT. */
export function briefText(brief) {
  for (let cap = FIRST_CAP; cap >= 1; cap = cap > 4 ? cap - 2 : cap - 1) {
    const text = renderBrief(brief, cap);
    if (text.length <= BRIEF_LIMIT) return text;
  }
  return `${renderBrief(brief, 0).slice(0, BRIEF_LIMIT - 40)}\n... cut at the limit\n`;
}

/** brief --run-dir <path>: the whole run in a short text. */
export function cmdBrief(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readState(dir);
  return briefText(briefOf(dir, state, readGraph(dir), env));
}

// ---------------------------------------------------------------------------
// Outcome
// ---------------------------------------------------------------------------

const RISKS = ["high", "medium", "low"];

/** The outcome of a run of session units. */
export function sessionOutcomeOf(dir, state, graph, env = process.env) {
  const opened = openedGates(state, graph);
  const statuses = statusesOf(state, graph, opened);
  const finished = graph.units.every((u) => TERMINAL.has(statuses[u.id]));
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  const landed = [];
  const notLanded = [];
  for (const u of graph.units) {
    const status = statuses[u.id];
    const entry = state.units[u.id] ?? {};
    if (LANDED.has(status))
      landed.push({ id: u.id, title: u.title, pr: entry.pr ?? null });
    else {
      const dep = status === "blocked" ? stoppedDependency(u, statuses) : null;
      const needs = (u.depends_on ?? []).filter(
        (d) => !LANDED.has(statuses[d])
      );
      notLanded.push({
        id: u.id,
        title: u.title,
        status,
        why:
          entry.reason ??
          (dep
            ? `dependency ${dep.id} is ${dep.status}`
            : needs.length > 0
              ? `waits for ${needs.join(", ")}`
              : u.kind === "gate"
                ? "the gate is closed"
                : `not started (${status})`),
        recovery: entry.recovery?.action ?? null
      });
    }
  }
  const decisions = Object.fromEntries(RISKS.map((r) => [r, []]));
  for (const d of readJsonl(join(dir, "decisions.jsonl"))) {
    const risk = RISKS.includes(d.risk) ? d.risk : "low";
    decisions[risk].push({ id: d.id, decision: short(d.decision, 160) });
  }
  const queue = readQueue(dir);
  return {
    status: finished ? runStatus(statuses) : "running",
    finished,
    request: state.request,
    summary: `${landed.length} of ${graph.units.length} units landed`,
    landed,
    not_landed: notLanded,
    decisions,
    deferred: queue
      .filter((i) => i.status === "deferred")
      .map((i) => ({
        id: i.id,
        unit: i.unit,
        title: i.title,
        reason: i.deferred?.reason ?? null
      })),
    questions_waiting: queue.filter((i) => i.status === "waiting").length,
    resume: resumeCommand(dir),
    units: byId.size
  };
}

/**
 * outcome --run-dir <path>. A graph with session units gets the outcome of the
 * session; any other graph keeps the outcome of the engine.
 */
export function cmdOutcome(options, env = process.env) {
  const dir = runDirOf(options);
  const graph = readGraph(dir);
  if (!graph?.units.some((u) => SESSION_KINDS.includes(u.kind)))
    return cmdEngineOutcome(options, env);
  const state = readState(dir);
  const outcome = sessionOutcomeOf(dir, state, graph, env);
  if (outcome.finished && state.phase !== "done")
    updateState(
      dir,
      (s) => {
        s.phase = "done";
      },
      env
    );
  return outcome;
}
