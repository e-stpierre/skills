// esp-orchestrate scheduler: which units may start now and why the others
// wait, and how many workers a graph needs.
//
// Two units may run together only when that is clearly safe: the graph is not
// sequential, neither depends on the other, both list their files and the
// lists do not overlap, and they share no exclusive resource. A unit with no
// file list runs beside no other one of its repository. No milestone that conflicts with a fix
// held for a file or a resource starts before that fix. An investigation is
// read-only, so it conflicts with nothing, but it counts toward max_parallel
// like every child.
// A check, a release, an await-pr still looking for its pull request and a gate
// have no session: they take no slot and conflict with nothing.
//
// Both commands only read. The session starts the units and opens the workers.

import { filesOverlap } from "../../plan.mjs";
import { now } from "../../runs.mjs";
import { configOf, runDirOf, stringOption } from "../ship/state.mjs";
import { isLanded, parseEpic, readEpic } from "./epic.mjs";
import { isSameRepo, topoOrder } from "./graph.mjs";
import { criticalHoldOf } from "./limits.mjs";
import { isWaitUnit, LANDED, WAIT_KINDS } from "./units.mjs";
import { readQueue } from "./queue.mjs";
import {
  MAX_PARALLEL_LIMIT,
  OrchestrateError,
  readGraph,
  readState
} from "./state.mjs";

const unique = (list) => [...new Set(list)];

// ---------------------------------------------------------------------------
// Scope (init --only)
// ---------------------------------------------------------------------------

/** An ID compared loosely: `M3`, `3` and `03` are the same milestone. */
const looseId = (id) =>
  String(id)
    .toLowerCase()
    .replace(/^m(?=\d)/, "")
    .replace(/^0+(?=\d)/, "");

/**
 * The units of the graph that `only` (init --only: IDs and ranges of IDs in
 * checklist order, comma-separated) keeps, or null when the run has no
 * --only. The fix and investigate units the session adds are always kept. A
 * bound that names no unit keeps nothing.
 */
export function scopeOf(graph, only) {
  if (!only) return null;
  const units = graph.units;
  const indexOf = (id) => units.findIndex((u) => looseId(u.id) === looseId(id));
  const kept = new Set(units.filter(isRepair).map((u) => u.id));
  for (const part of only.split(",")) {
    const [from, to = from] = part.split("-");
    const a = indexOf(from);
    const b = indexOf(to);
    if (a === -1 || b === -1) continue;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++)
      kept.add(units[i].id);
  }
  // A release belongs to the milestones that need it, and to no range.
  for (const unit of units)
    if (unit.kind === "release") {
      if (units.some((u) => u.depends_on?.includes(unit.id) && kept.has(u.id)))
        kept.add(unit.id);
      else kept.delete(unit.id);
    }
  return kept;
}

/** True when the unit is outside the --only of the run. */
export const isOutside = (scope, id) => scope !== null && !scope.has(id);

// ---------------------------------------------------------------------------
// Pairs
// ---------------------------------------------------------------------------

/** Unit ID -> every unit it depends on, directly or not. */
function dependencyClosure(graph) {
  const byId = new Map(graph.units.map((u) => [u.id, u]));
  const closure = new Map();
  for (const id of topoOrder(graph)) {
    const all = new Set();
    for (const dep of byId.get(id).depends_on ?? []) {
      all.add(dep);
      for (const d of closure.get(dep)) all.add(d);
    }
    closure.set(id, all);
  }
  return closure;
}

/** No list, or an empty one, says nothing about what a unit touches. */
const hasFiles = (unit) => (unit.files ?? []).length > 0;

const sameRepo = (a, b) =>
  String(a.repo ?? "").toLowerCase() === String(b.repo ?? "").toLowerCase();

/** The files two units share, each as the narrower of the two entries. */
function sharedFiles(a, b) {
  if (!hasFiles(a) || !hasFiles(b) || !sameRepo(a, b)) return [];
  return unique(
    a.files.flatMap((f) =>
      b.files
        .filter((g) => filesOverlap([f], [g]))
        .map((g) => (g.length > f.length ? g : f))
    )
  );
}

/** What keeps two independent units apart. */
export function pairFacts(a, b) {
  // Two repositories share no file, so a missing list says nothing about them.
  const apart = Boolean(a.repo && b.repo) && !sameRepo(a, b);
  const own = new Set((b.resources ?? []).map((r) => r.toLowerCase()));
  return {
    resources: unique((a.resources ?? []).map((r) => r.toLowerCase())).filter(
      (r) => own.has(r)
    ),
    files: sharedFiles(a, b),
    missing_files: apart
      ? []
      : [a, b].filter((u) => !hasFiles(u)).map((u) => u.id)
  };
}

/** Why `unit` cannot run beside the busy units, or null when it can. */
function conflictOf(unit, busy, sequential) {
  if (unit.kind === "investigate") return null;
  const conflicts = [];
  for (const other of busy) {
    if (other.kind === "investigate") continue;
    const facts = pairFacts(unit, other);
    if (sequential) conflicts.push({ id: other.id, reason: "sequential" });
    else if (facts.resources.length > 0)
      conflicts.push({ id: other.id, reason: "resource", facts });
    else if (facts.files.length > 0 || facts.missing_files.length > 0)
      conflicts.push({ id: other.id, reason: "files", facts });
  }
  if (conflicts.length === 0) return null;
  const { reason } = conflicts[0];
  const same = conflicts.filter((c) => c.reason === reason);
  const all = (key) => unique(same.flatMap((c) => c.facts[key]));
  const hold = { reason, with: same.map((c) => c.id) };
  if (reason === "resource") hold.resources = all("resources");
  if (reason === "files") {
    hold.files = all("files");
    hold.missing_files = all("missing_files");
  }
  return hold;
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

/**
 * The milestone a sequential graph is at: its first ship or gate not landed
 * that the run may start (`inScope`: not left out by --only). Only milestones
 * have an order, so a fix added at the end of the graph still runs before the
 * milestone that waits for it. A milestone outside --only never lands, so it
 * holds no other: an explicit depends_on still does.
 */
function currentMilestone(graph, landed, inScope = () => true) {
  const milestones = graph.units.filter((u) =>
    ["ship", "gate"].includes(u.kind)
  );
  const ids = new Set(milestones.map((u) => u.id));
  const units = milestones.map((u) => ({
    id: u.id,
    depends_on: (u.depends_on ?? []).filter((d) => ids.has(d))
  }));
  return topoOrder({ units }).find((id) => !landed(id) && inScope(id)) ?? null;
}

/** True while a usage limit { until } holds. With no reset time, it holds. */
export const limitHolds = (limit, at) =>
  Boolean(limit) && !(limit.until && Date.parse(limit.until) <= at.getTime());

/** Unit ID -> the items it cannot continue without until the owner answers. */
function awaitedItems(queue) {
  const items = new Map();
  for (const item of queue)
    if (item.status === "waiting" && item.decided?.action === "ask-and-wait")
      for (const id of item.blocks)
        items.set(id, [...(items.get(id) ?? []), item.id]);
  return items;
}

/** Units that repair the run: something already started waits for them. */
const isRepair = (unit) => ["fix", "investigate"].includes(unit.kind);

/**
 * What may start now and why the rest waits, in checklist order, except that
 * the ready fixes and investigations get a slot before the other units, and a
 * fix held with files or resource holds the units that conflict with it:
 * - start: the units to start, all of them together, with the waits a resume
 *   left to restart (`restart: true`)
 * - running: the units with a child or a wait
 * - held: the units with every dependency landed that cannot start, each with
 *   a reason: decision (an answer of the owner, see `items`), files,
 *   resource, limit, sequential, usage-limit or critical (an open critical
 *   stop of limits.mjs holds it)
 * - waiting: the units with a dependency left (`needs`)
 * - gates: the closed gates that wait only for the owner
 * - stopped: the units that failed, are stuck or wait for a human
 * - outside: the units left out by the --only of the run, never started
 * `opened` holds the gates ticked since the graph was recorded, and `queue` the
 * items of the queue: one that must wait for the owner (`ask-and-wait`) holds
 * the units it blocks. A usage limit is read from `usage_limit: { until }` of
 * the state.
 */
export function scheduleOf(
  state,
  graph,
  { opened = new Set(), queue = [], at = new Date() } = {}
) {
  const entryOf = (id) => state.units[id] ?? { status: "pending" };
  const landed = (id) => LANDED.has(entryOf(id).status) || opened.has(id);
  const scope = scopeOf(graph, state.settings.only);
  const started = (id) => ["running", "waiting"].includes(entryOf(id).status);
  const sequential = graph.mode === "sequential";
  const current = sequential
    ? currentMilestone(
        graph,
        landed,
        (id) => !isOutside(scope, id) || started(id)
      )
    : null;
  const closure = dependencyClosure(graph);
  const limited = limitHolds(state.usage_limit, at);
  const awaited = awaitedItems(queue);
  const max = state.settings.max_parallel;
  const unlanded = graph.units.filter((u) => !landed(u.id));
  // A unit outside --only never starts; one already running still counts.
  const left = unlanded.filter((u) => !isOutside(scope, u.id) || started(u.id));
  const children = left.filter((u) => entryOf(u.id).status === "running");
  const out = {
    mode: graph.mode ?? "auto",
    max_parallel: max,
    start: [],
    running: [],
    held: [],
    waiting: [],
    gates: [],
    stopped: [],
    outside: unlanded.filter((u) => !left.includes(u)).map((u) => u.id)
  };
  const ready = [];
  for (const unit of left) {
    const { id } = unit;
    const entry = entryOf(id);
    // A wait that a resume marked to restart has no polling process left:
    // offer it again (wait start relaunches it with its state file).
    if (
      entry.status === "waiting" &&
      state.waits?.[id]?.restart === true &&
      isWaitUnit(unit, entry)
    ) {
      out.start.push({
        id,
        kind: unit.kind,
        title: unit.title,
        repo_dir: unit.repo_dir ?? null,
        run_dir: entry.run_dir ?? unit.run_dir ?? null,
        pr: entry.pr ?? unit.pr ?? null,
        wait: true,
        restart: true
      });
      continue;
    }
    if (started(id)) {
      out.running.push(id);
      continue;
    }
    if (!["pending", "blocked"].includes(entry.status)) {
      out.stopped.push({
        id,
        status: entry.status,
        reason: entry.reason ?? null
      });
      continue;
    }
    const needs = (unit.depends_on ?? []).filter((d) => !landed(d));
    if (needs.length > 0) {
      out.waiting.push({ id, needs });
      continue;
    }
    if (unit.kind === "gate") {
      out.gates.push(id);
      continue;
    }
    ready.push(unit);
  }
  // The fixes that wait for a file or a resource: they take no slot yet.
  const reserved = [];
  for (const unit of [
    ...ready.filter(isRepair),
    ...ready.filter((u) => !isRepair(u))
  ]) {
    const { id } = unit;
    const entry = entryOf(id);
    if (awaited.has(id)) {
      out.held.push({ id, reason: "decision", items: awaited.get(id) });
      continue;
    }
    if (!isWaitUnit(unit, entry)) {
      // A running unit that waits for this one does not stand in its way.
      const busy = [
        ...children.filter((c) => !closure.get(c.id).has(id)),
        ...(isRepair(unit) ? [] : reserved)
      ];
      const stop = criticalHoldOf(state, unit);
      const hold = limited
        ? { reason: "usage-limit", until: state.usage_limit.until ?? null }
        : stop
          ? { reason: "critical", stop: stop.id, cause: stop.cause }
          : sequential && unit.kind === "ship" && id !== current
            ? { reason: "sequential", with: [current] }
            : (conflictOf(unit, busy, sequential) ??
              (children.length >= max
                ? { reason: "limit", with: children.map((c) => c.id) }
                : null));
      if (hold) {
        out.held.push({ id, ...hold });
        if (unit.kind === "fix" && ["files", "resource"].includes(hold.reason))
          reserved.push(unit);
        continue;
      }
      children.push(unit);
    }
    out.start.push({
      id,
      kind: unit.kind,
      title: unit.title,
      repo_dir: unit.repo_dir ?? null,
      run_dir: entry.run_dir ?? unit.run_dir ?? null,
      pr: entry.pr ?? unit.pr ?? null,
      // A check, or an await-pr still looking for its pull request, starts
      // its wait (wait start) instead of a child.
      ...(isWaitUnit(unit, entry) ? { wait: true } : {}),
      // A new child continues the work of the last one.
      ...(entry.resume ? { resume: true } : {})
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

/**
 * The largest set of units that are all compatible in pairs, stopping at
 * `max`. Among the sets of that size, the first one in checklist order.
 */
function largestSet(units, compatible, max) {
  let best = [];
  const grow = (set, candidates) => {
    if (set.length > best.length) best = set;
    for (let i = 0; i < candidates.length; i++) {
      const reach = set.length + candidates.length - i;
      if (best.length >= max || reach <= best.length) return;
      const unit = candidates[i];
      grow(
        [...set, unit],
        candidates.slice(i + 1).filter((other) => compatible(unit, other))
      );
    }
  };
  grow([], units);
  return best;
}

/**
 * Why fewer than `max` units run together, or null. `free` is the peak the
 * dependencies alone would allow.
 */
function peakReason({ ships, sequential, free, peak, max, missing, apart }) {
  if (peak >= max) return null;
  if (ships === 0) return "No milestone is left to ship";
  if (ships === 1) return "One milestone is left to ship";
  if (sequential) return "The milestones run strictly in order";
  const parts = [];
  if (free < max)
    parts.push(
      free === ships
        ? `only ${ships} milestones are left`
        : `the dependencies let at most ${free} run together`
    );
  if (free > peak && missing.length > 0)
    parts.push(
      `no complete **Files** list in ${missing.map((m) => m.id).join(", ")}`
    );
  if (free > peak && apart.length > 0)
    parts.push(
      `a shared file or exclusive resource keeps apart ${apart
        .map((p) => p.units.join(" and "))
        .join(", ")}`
    );
  const text = parts.join("; ");
  return text[0].toUpperCase() + text.slice(1);
}

/**
 * The workers a graph needs: min(max, peak) + spare, where the peak is the
 * largest number of unfinished ship units that may run together. With several
 * repositories, each one gets its own peak, since a worker stays in one.
 * - repos: the workers of each repository, in checklist order
 * - units: the units behind the peak
 * - missing_files: the units that only a missing file list keeps from
 *   overlapping another one, with the tasks that lack it
 * - apart: the independent pairs that share a file or an exclusive resource
 * Units in order by their dependencies are in neither list.
 */
export function poolOf(graph, landed, { max, spare }) {
  const left = graph.units.filter((u) => !landed(u.id));
  const ships = left.filter((u) => u.kind === "ship");
  const sequential = graph.mode === "sequential";
  const closure = dependencyClosure(graph);
  const independent = (a, b) =>
    !closure.get(a.id).has(b.id) && !closure.get(b.id).has(a.id);
  const apart = [];
  const missing = new Set();
  const compatible = new Map(ships.map((u) => [u.id, new Set()]));
  if (!sequential)
    ships.forEach((a, i) => {
      for (const b of ships.slice(i + 1)) {
        if (!independent(a, b)) continue;
        const { resources, files, missing_files } = pairFacts(a, b);
        if (resources.length > 0 || files.length > 0)
          apart.push({ units: [a.id, b.id], files, resources });
        else if (missing_files.length > 0)
          for (const id of missing_files) missing.add(id);
        else compatible.get(a.id).add(b.id);
      }
    });
  const set = largestSet(ships, (a, b) => compatible.get(a.id).has(b.id), max);
  // With no milestone yet (a plan to write first), one worker still runs it.
  const work = left.some((u) => !["gate", ...WAIT_KINDS].includes(u.kind));
  const peak = set.length || (work ? 1 : 0);
  // A worker only takes units of its own repository.
  const groups = new Map();
  for (const unit of left) {
    if (["gate", ...WAIT_KINDS].includes(unit.kind)) continue;
    const repo = unit.repo ?? graph.epic?.repo ?? null;
    const key = String(repo ?? "").toLowerCase();
    if (!groups.has(key))
      groups.set(key, { repo, repo_dir: unit.repo_dir ?? null, ships: [] });
    if (unit.kind === "ship") groups.get(key).ships.push(unit);
  }
  const repos = [...groups.values()].map((g) => ({
    repo: g.repo,
    repo_dir: g.repo_dir,
    workers:
      groups.size === 1
        ? peak
        : largestSet(g.ships, (a, b) => compatible.get(a.id).has(b.id), max)
            .length || 1
  }));
  // The spare workers go to the home repository, or to the first one.
  const home = repos.find((r) => isSameRepo(r.repo, graph.epic?.repo));
  if (repos.length > 0) (home ?? repos[0]).workers += spare;
  const missingFiles = ships
    .filter((u) => missing.has(u.id))
    .map((u) => ({ id: u.id, tasks: u.files_missing ?? [] }));
  return {
    workers:
      repos.length > 0
        ? repos.reduce((n, r) => n + r.workers, 0)
        : Math.min(max, peak) + spare,
    repos,
    peak,
    max_parallel: max,
    pool_spare: spare,
    mode: graph.mode ?? "auto",
    units: set.map((u) => u.id),
    reason: peakReason({
      ships: ships.length,
      sequential,
      free: largestSet(ships, independent, max).length,
      peak,
      max,
      missing: missingFiles,
      apart
    }),
    missing_files: missingFiles,
    apart
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function recordedRun(options) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  if (!graph)
    throw new OrchestrateError(
      `No task graph recorded in ${dir}: run "orchestrate.mjs intake --record" first`
    );
  return { dir, state, graph };
}

/**
 * The gates the owner ticked in the epic index since intake. The index is
 * read again only while a gate is closed.
 */
export function openedGates(state, graph) {
  const closed = graph.units.filter(
    (u) => u.kind === "gate" && !LANDED.has(state.units[u.id]?.status)
  );
  if (closed.length === 0 || !graph.epic) return new Set();
  const ticked = new Set(
    parseEpic(graph.epic.index)
      .milestones.filter((m) => !m.plan && m.ticked)
      .map((m) => m.id)
  );
  return new Set(closed.map((u) => u.id).filter((id) => ticked.has(id)));
}

/** schedule --run-dir <path>: what may start now, and why the rest waits. */
export function cmdSchedule(options, env = process.env) {
  const { dir, state, graph } = recordedRun(options);
  return scheduleOf(state, graph, {
    opened: openedGates(state, graph),
    queue: readQueue(dir),
    at: now(env)
  });
}

/**
 * pool --run-dir <path> | --epic <index>: the workers the recorded graph
 * needs, or an epic with no run. Writes nothing.
 */
export function cmdPool(options, env = process.env) {
  const file = stringOption(options.epic);
  if (Boolean(file) === Boolean(options["run-dir"]))
    throw new OrchestrateError("pool takes either --run-dir or --epic", 2);
  if (file) {
    const { graph, states, config } = readEpic(file, {
      projectDir: stringOption(options["project-dir"]),
      env
    });
    return poolOf(graph, (id) => isLanded(states[id].state), {
      max: Math.min(config.orchestrate.max_parallel, MAX_PARALLEL_LIMIT),
      spare: config.orchestrate.pool_spare
    });
  }
  const { state, graph } = recordedRun(options);
  // A unit outside --only needs no worker, like a landed one.
  const scope = scopeOf(graph, state.settings.only);
  const done = (id) =>
    LANDED.has(state.units[id]?.status) || isOutside(scope, id);
  return poolOf(graph, done, {
    max: state.settings.max_parallel,
    spare: configOf(state.config_snapshot).orchestrate.pool_spare
  });
}
