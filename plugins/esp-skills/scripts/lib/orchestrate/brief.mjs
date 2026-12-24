// esp-orchestrate brief and outcome: the whole run in one short output, for a
// session that remembers nothing (after a compaction or a resume).
//
// Nothing is computed twice. The units that may start and those held come
// from the scheduler, the questions from the queue, the response to a stopped
// unit from its recovery, and the answers of the owner from the decisions. The
// brief counts the finished units and cuts every list at a limit, saying how
// many were left out, so it stays under BRIEF_LIMIT characters.
//
// events.jsonl holds what happened ({ at, type, unit, text }), written by the
// wait (events.mjs). An event is handled when it has `handled: true` (events
// done) or is not newer than state.events_handled_at.

import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { now } from "../../runs.mjs";
import { configOf, runDirOf } from "../ship/state.mjs";
import { childCommands } from "./claude-cli.mjs";
import { autonomyOf } from "./decide.mjs";
import { TICKS_UNIT, untickedRows } from "./epic.mjs";
import { newerVersion } from "./plugin-version.mjs";
import { readQueue } from "./queue.mjs";
import { REPEATED } from "./recover.mjs";
import {
  isOutside,
  limitHolds,
  openedGates,
  scheduleOf,
  scopeOf
} from "./schedule.mjs";
import {
  OrchestrateError,
  readGraph,
  readState,
  updateState
} from "./state.mjs";
import {
  deferredUnits,
  effectiveStatuses,
  housekeepingIssues,
  LANDED,
  resumeCommand,
  runStatus,
  stoppedDependency,
  TERMINAL
} from "./units.mjs";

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

/**
 * What the response to a stopped unit asks the session to do. `awaited` holds
 * the items that must wait for the owner.
 */
function stoppedAction(id, entry, awaited) {
  const action = entry.recovery?.action;
  const by = { fix: "fix", investigate: "investigate" }[action];
  if (by)
    return `unit add --kind ${by} --blocks ${id} (${entry.recovery.case}): ${id} goes again after it`;
  // Only the owner sends a unit past its recoveries again.
  const retry = `unit retry ${id}${entry.recovery?.case === REPEATED ? " --by owner" : ""}`;
  const items = awaited
    .filter((i) => i.unit === id || i.blocks.includes(id))
    .map((i) => i.id);
  if (items.length > 0)
    return `wait for the answer to ${items.join(", ")}, then ${retry}`;
  if (entry.status === "stuck") return `ask the owner, then ${retry}`;
  if (action === "decide")
    return `queue add --unit ${id} --blocks ${id} and decide, then ${retry}`;
  if (action === "critical-stop")
    return `critical add --units ${id} --action <what the owner must do> [--check <command>], push it, then critical clear once fixed`;
  if (entry.recovery?.case === "merge-denied")
    return `the owner merges ${entry.pr ?? "its pull request"}, in the session of child open ${id} or on GitHub (record --unit ${id} lands it), or adds the merge-rule, then ${retry}`;
  if (action === "ask-owner" || entry.status === "awaiting-human")
    return `ask the owner, then ${retry}`;
  return `look at ${id} (${entry.status}), then unit add or unit retry`;
}

/** The facts of the brief, before any cut. */
export function briefOf(dir, state, graph, env = process.env) {
  const config = configOf(state.config_snapshot).orchestrate;
  const { autonomy, askOn } = autonomyOf(state);
  const opened = graph ? openedGates(state, graph) : new Set();
  const queue = readQueue(dir);
  const events = unhandledEvents(dir, state);
  const at = now(env);
  const limit = limitHolds(state.usage_limit, at) ? state.usage_limit : null;
  const brief = {
    request: state.request,
    epic: graph?.epic?.title ?? null,
    phase: state.phase,
    plugin: {
      version: state.plugin_version ?? null,
      newer: newerVersion(state, env)
    },
    settings: {
      mode: graph?.mode ?? "auto",
      autonomy,
      ask_on: askOn,
      max_parallel: state.settings.max_parallel,
      pool_spare: config.pool_spare,
      max_recoveries: config.max_recoveries,
      merge_policy: state.settings.merge_policy,
      launcher: state.settings.launcher ?? config.launcher ?? "background",
      only: state.settings.only ?? null,
      usage_limit: limit
    },
    progress: null,
    running: [],
    held: [],
    stopped: [],
    events,
    questions: queue.filter((i) => i.status === "waiting"),
    open: queue.filter((i) => i.status === "open"),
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
      ? scheduleOf(state, graph, { opened, queue, at })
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
      pr: state.units[u.id]?.pr ?? null,
      open: childCommands(u.id, state.units[u.id]?.child)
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
  if (state.phase === "done")
    next.push({ action: "outcome", note: "the run is done" });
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
  if (brief.open.length > 0)
    next.push({
      action: "triage",
      note: `${brief.open.length} open item(s), from ${brief.open[0].id}: decide, resolve or defer each one`
    });
  const awaited = brief.questions.filter(
    (i) => i.decided?.action === "ask-and-wait"
  );
  for (const s of brief.stopped)
    next.push({
      action: "recover",
      note: stoppedAction(s.id, s.entry, awaited)
    });
  for (const u of schedule?.start ?? [])
    next.push({
      action: "start",
      note: `${u.id}${u.wait ? " (wait start)" : u.resume ? " (resume)" : ""} ${short(u.title, 50)}`
    });
  for (const id of brief.gates)
    next.push({
      action: "wait-owner",
      note: `gate ${id} is closed: ${short(byId.get(id)?.title, 50)}`
    });
  if (limit)
    next.push({
      action: "wait",
      note: `usage limit${limit.until ? ` until ${limit.until}` : ""}`
    });
  const scope = scopeOf(graph, state.settings.only);
  const deferred = deferredUnits(state);
  if (next.length === 0 && deferred.length > 0)
    next.push({
      action: "wait",
      note: `the child of ${deferred.join(", ")} still ends its work after the merge`
    });
  if (
    next.length === 0 &&
    graph.units
      .filter((u) => !isOutside(scope, u.id))
      .every((u) => TERMINAL.has(statuses[u.id]))
  ) {
    const rows = byId.has(TICKS_UNIT)
      ? []
      : untickedRows(graph, (id) => statuses[id] === "merged");
    next.push(
      rows.length > 0
        ? {
            action: "tick-index",
            note: `unit add ${TICKS_UNIT} --kind fix --repo ${graph.epic.repo} --files ${relative(state.project_dir ?? ".", graph.epic.index).replace(/\\/g, "/")} --brief "Tick the rows ${rows.join(", ")} of ## Milestones: their pull requests are merged. Change nothing else"`
          }
        : { action: "outcome", note: "every unit is terminal" }
    );
  } else if (next.length === 0)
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
    `Settings: max_parallel ${s.max_parallel}, pool_spare ${s.pool_spare}, max_recoveries ${s.max_recoveries}, merge ${s.merge_policy}, launcher ${s.launcher}${s.only ? `, only ${s.only}` : ""}${s.usage_limit ? `, usage limit until ${s.usage_limit.until ?? "unknown"}` : ""}`
  ];
  if (brief.plugin?.newer)
    out.push(
      `Plugin: ${brief.plugin.version}; ${brief.plugin.newer} is installed, for a --resume in a fresh session`
    );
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
      brief.running.map((u) =>
        [
          `${u.id} ${short(u.title, 50)} [${u.status}]${u.pr ? ` ${u.pr}` : ""}`,
          ...(u.open.length > 0 ? [`  open: ${u.open.join(" | ")}`] : [])
        ].join("\n")
      ),
      cap
    ),
    ...listOf(
      "Held",
      brief.held.map(
        (h) =>
          `${h.id}: ${h.reason}${h.stop ? ` ${h.stop} (${h.cause})` : ""}${h.with?.length ? ` with ${h.with.join(", ")}` : ""}${h.items ? ` on ${h.items.join(", ")}` : ""}${h.until ? ` until ${h.until}` : ""}`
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
    ),
    ...listOf(
      "Open queue items",
      brief.open.map(
        (i) => `${i.id} (${i.unit}, ${i.kind}) ${short(i.title, 70)}`
      ),
      cap
    )
  );
  const q = Object.entries(brief.queue_counts)
    .filter(([k]) => !["waiting", "open"].includes(k))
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
  const scope = scopeOf(graph, state.settings.only);
  const outside = (u) =>
    isOutside(scope, u.id) && !["running", "waiting"].includes(statuses[u.id]);
  const finished = graph.units
    .filter((u) => !outside(u))
    .every((u) => TERMINAL.has(statuses[u.id]));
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
          (outside(u)
            ? `outside --only ${state.settings.only}`
            : dep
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
  const { dirty, issues } = housekeepingIssues(state, graph);
  return {
    // Units outside --only were never meant to land in this run.
    status: finished
      ? runStatus(
          Object.fromEntries(
            graph.units
              .filter((u) => !outside(u))
              .map((u) => [u.id, statuses[u.id]])
          )
        )
      : "running",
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
    open: queue
      .filter((i) => i.status === "open")
      .map((i) => ({ id: i.id, unit: i.unit, kind: i.kind, title: i.title })),
    questions_waiting: queue.filter((i) => i.status === "waiting").length,
    dirty,
    housekeeping_issues: issues,
    resume: resumeCommand(dir),
    units: byId.size
  };
}

/**
 * outcome --run-dir <path>: what landed, what did not and why, the decisions
 * by risk, the deferred and open items, and what housekeeping left. Marks the
 * run done once every unit in its scope is terminal.
 */
export function cmdOutcome(options, env = process.env) {
  const dir = runDirOf(options);
  const graph = readGraph(dir);
  if (!graph)
    throw new OrchestrateError(
      `No task graph recorded in ${dir}: run "orchestrate.mjs intake --record" first`
    );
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
