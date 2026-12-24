#!/usr/bin/env node
// esp-retro: measure how sessions and their subagents used their context.
//
// Reads Claude Code session transcripts (main sessions and their subagents,
// through lib/transcript.mjs) and, for each esp-skills run directory given,
// the esp-ship facts it recorded (milestone usage, reuse decisions, budgets,
// carried failures, probe files left in the workspace). Prints JSON with one
// entry per main session, the flags worth a look, and the distribution of
// peak context per group, so the skill reads only the transcripts it needs.
// An esp-orchestrate run also gets its child sessions, found by ID in their
// worktrees, its tokens split between the orchestrator and its children, its
// wake-ups, events and recoveries.
//
// One command, collect. ESP_RUNS_NOW (ISO date-time) fixes the clock, for
// tests. Exit codes: 0 success, 1 failed operation, 2 usage error.

import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "./config.mjs";
import { RunsError, now } from "./runs.mjs";
import { RECOVERIES, REPEATED } from "./lib/orchestrate/recover.mjs";
import {
  findSessionTranscript,
  projectSessions,
  sessionSubagents,
  transcriptUsage
} from "./lib/transcript.mjs";

export class RetroError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "RetroError";
    this.exitCode = exitCode;
  }
}

const BOM = String.fromCharCode(0xfeff);
const MINUTE = 60000;
const SLACK_MINUTES = 5;
const DEFAULT_DAYS = 7;
const BOOLEAN = new Set(["help", "errors"]);
const REPEATABLE = new Set(["run-dir", "session"]);
const VALUED = new Set(
  "run-dir project-dir since until session match soft hard format".split(" ")
);

// Arguments and readers

export function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h") {
      options.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!BOOLEAN.has(key) && !VALUED.has(key))
      throw new RetroError(`Unknown option: --${key}`, 2);
    let value = true;
    if (VALUED.has(key)) {
      value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "")
        throw new RetroError(`--${key} requires a value`, 2);
    }
    if (REPEATABLE.has(key))
      options[key] = [...(options[key] ?? []), ...String(value).split(",")];
    else options[key] = value;
  }
  return { command: positional[0], args: positional.slice(1), options };
}

function readJson(path) {
  try {
    const text = readFileSync(path, "utf8");
    return JSON.parse(text.startsWith(BOM) ? text.slice(1) : text);
  } catch {
    return null;
  }
}

function readJsonl(path) {
  try {
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .flatMap((line) => {
        try {
          return line.trim() ? [JSON.parse(line)] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** A date option: `YYYY-MM-DD` (local day, its end with `endOfDay`) or an ISO date-time. */
export function parseDate(text, endOfDay = false) {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const date = day
    ? new Date(+day[1], +day[2] - 1, +day[3] + (endOfDay ? 1 : 0), 0, 0, 0, 0)
    : new Date(text);
  if (Number.isNaN(date.getTime()))
    throw new RetroError(`Invalid date: ${text}`, 2);
  return day && endOfDay ? new Date(date.getTime() - 1) : date;
}

function tokens(value, name, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0)
    throw new RetroError(`--${name} expects a positive integer`, 2);
  return n;
}

const time = (iso) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) ? t : null;
};

// Sessions

const API_LIMIT = /usage_limit|rate_limit|429|overloaded/i;

function compact(u, withErrors) {
  const bash = u.tools.Bash ?? 0;
  return {
    path: u.path,
    model: u.model,
    start: u.start,
    end: u.end,
    minutes: u.minutes,
    turns: u.turns,
    first_context: u.first_context,
    peak_context: u.peak_context,
    last_context: u.last_context,
    output_tokens: u.output_tokens,
    cache_read_tokens: u.cache_read_tokens,
    cache_write_tokens: u.cache_write_tokens,
    tool_calls: u.tool_calls,
    bash_share: u.tool_calls
      ? Math.round((bash / u.tool_calls) * 100) / 100
      : 0,
    tools: u.tools,
    tool_error_count: u.tool_errors.length,
    api_error_count: u.api_errors.length,
    api_error_samples: [...new Set(u.api_errors.map((e) => e.error))].slice(
      0,
      3
    ),
    ...(withErrors
      ? { tool_errors: u.tool_errors, api_errors: u.api_errors }
      : {}),
    compactions: u.compactions,
    dropped_tokens: u.dropped_tokens,
    continuations: u.continuations,
    last_event: u.last_event
  };
}

function subagentEntry({ agent_id, meta }, u, withErrors) {
  // A delivered report is a finish, whatever the meta says. The meta alone
  // proves nothing: it keeps the flag of an earlier piece of work.
  const finishedFlag =
    meta && u.last_event !== "handback" ? Boolean(meta.finished) : null;
  const cut = finishedFlag === false || !u.ended_with_answer;
  return {
    agent_id,
    agent_type: meta?.agentType ?? null,
    description: meta?.description ?? null,
    ...compact(u, withErrors),
    model: meta?.model ?? u.model,
    finished: cut ? "cut" : "yes",
    cut_reason: !cut
      ? null
      : finishedFlag === false
        ? "no finished flag in its meta"
        : u.last_event === "answer"
          ? "new work after its last report, and no report of it"
          : `transcript ends on ${u.last_event ?? "nothing"}`
  };
}

function sessionEntry(sessionId, u, withErrors) {
  const subagents = [];
  for (const sub of sessionSubagents(u.path)) {
    const su = transcriptUsage(sub.path, { subagent: true });
    if (su) subagents.push(subagentEntry(sub, su, withErrors));
  }
  subagents.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return {
    session_id: sessionId,
    // orchestrator or child for the sessions of an esp-orchestrate run
    role: null,
    first_prompt: u.first_prompt?.slice(0, 200) ?? null,
    ...compact(u, withErrors),
    subagents
  };
}

const overlaps = (u, from, to) => {
  const start = time(u.start);
  const end = time(u.end);
  if (start === null || end === null) return false;
  return (to === null || start <= to) && (from === null || end >= from);
};

/** Main session transcripts of `projects` active between `from` and `to` (ms or null). */
function sessionsIn(projects, from, to, env, cache) {
  const found = [];
  for (const project of projects)
    for (const s of projectSessions(project, { env })) {
      if (from !== null && time(s.mtime) !== null && time(s.mtime) < from)
        continue;
      if (!cache.has(s.path)) cache.set(s.path, transcriptUsage(s.path));
      const u = cache.get(s.path);
      if (u && overlaps(u, from, to))
        found.push({ session_id: s.session_id, usage: u });
    }
  return found;
}

// Run directories

const localPath = (p) =>
  typeof p === "string" &&
  isAbsolute(expandHome(p)) &&
  existsSync(expandHome(p))
    ? resolve(expandHome(p))
    : null;

function probeFiles(dir) {
  if (!dir || !existsSync(dir)) return { dir, files: [] };
  const r = spawnSync(
    "git",
    ["-C", dir, "status", "--porcelain", "--untracked-files=all"],
    { encoding: "utf8" }
  );
  if (r.status !== 0) return { dir, files: [], error: r.stderr.trim() };
  const files = r.stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith("?? "))
    .map((l) => l.slice(3).replace(/^"|"$/g, ""))
    .filter((f) => basename(f).startsWith("zz-"));
  return { dir, files };
}

function milestoneFacts(state, snapshot) {
  const cost = snapshot?.ship?.reuse?.cost ?? {};
  return Object.entries(state?.milestones ?? {}).map(([id, m]) => {
    const b = m.usage?.builder ?? null;
    // start_context is the hand-over context of a continued builder.
    const growth =
      b?.growth ??
      (Number.isInteger(b?.peak_context) && Number.isInteger(b?.start_context)
        ? b.peak_context - b.start_context
        : null);
    return {
      id,
      title: m.title ?? null,
      complexity: m.complexity ?? null,
      status: m.status ?? null,
      attempts: m.attempts ?? null,
      reuse: m.reuse?.decision ?? null,
      reuse_reason: m.reuse?.reason ?? null,
      usage: m.usage ?? null,
      growth,
      cost: cost[m.complexity] ?? null,
      progress: Array.isArray(m.progress) ? m.progress.slice(-3) : [],
      progress_count: Array.isArray(m.progress) ? m.progress.length : 0
    };
  });
}

const RECOVERY_DECISION = /^Unit (\S+) \(([a-z-]+)\): (\S+)$/;
const RESUME_DECISION = /^Resume in session (\S+?):/;

/**
 * The esp-orchestrate facts of a run with an orchestrate.json, or null: the
 * orchestrator sessions (the session holding the run lock, the one it took
 * over, and each session a resume ran in), the child sessions (the child of
 * each unit and the Desktop workers), the wake-ups (the batches of events the
 * session handled: one `events done` per wake-up), the events by type, and
 * the recoveries logged by `record`, those that use up a recovery of their
 * unit counted apart.
 */
export function orchestrateFacts(dir, decisions) {
  const state = readJson(join(dir, "orchestrate.json"));
  if (!state) return null;
  const lock = readJson(join(dir, "orchestrator-lock.json"));
  const orchestrators = new Set(
    [lock?.session_id, lock?.took_over].filter(Boolean)
  );
  for (const d of decisions) {
    const m = RESUME_DECISION.exec(d.decision ?? "");
    if (m) orchestrators.add(m[1]);
  }
  const children = [];
  const add = (child) => {
    if (!child.session_id) return;
    const known = children.find((c) => c.session_id === child.session_id);
    if (known) {
      if (child.unit && !known.units.includes(child.unit))
        known.units.push(child.unit);
      return;
    }
    children.push({
      session_id: child.session_id,
      launcher: child.launcher ?? null,
      worker: child.worker ?? null,
      units: child.unit ? [child.unit] : []
    });
  };
  for (const [unit, entry] of Object.entries(state.units ?? {}))
    if (entry?.child)
      add({
        session_id: entry.child.session_id,
        launcher: entry.child.launcher,
        worker: entry.child.worker ?? null,
        unit
      });
  for (const w of state.pool?.workers ?? [])
    add({
      session_id: w.session_id,
      launcher: "desktop",
      worker: w.id ?? null,
      unit: w.unit ?? null
    });
  for (const c of children) orchestrators.delete(c.session_id);

  const events = readJsonl(join(dir, "events.jsonl"));
  const byType = {};
  for (const e of events) byType[e.type] = (byType[e.type] ?? 0) + 1;
  const handled = events.filter((e) => e.handled);
  const wakeUps = new Set(handled.map((e) => e.handled_at ?? e.id)).size;

  const recoveries = { total: 0, counted: 0, by_case: {}, by_unit: {} };
  for (const d of decisions) {
    const m =
      d.source === "policy" ? RECOVERY_DECISION.exec(d.decision ?? "") : null;
    if (!m) continue;
    const [, unit, name] = m;
    recoveries.total += 1;
    if (RECOVERIES[name]?.counts || name === REPEATED) recoveries.counted += 1;
    recoveries.by_case[name] = (recoveries.by_case[name] ?? 0) + 1;
    recoveries.by_unit[unit] = (recoveries.by_unit[unit] ?? 0) + 1;
  }
  return {
    project_dir: state.project_dir ?? null,
    orchestrator_sessions: [...orchestrators],
    child_sessions: children,
    wake_ups: wakeUps,
    events: {
      total: events.length,
      unhandled: events.length - handled.length,
      by_type: byType
    },
    recoveries
  };
}

export function readRun(dir, { projectDir, env }) {
  const path = resolve(expandHome(dir));
  const run = readJson(join(path, "run.json"));
  if (!run) throw new RetroError(`No readable run.json in ${path}`);
  const ship = readJson(join(path, "ship.json"));
  const state = readJson(join(path, "state.json"));
  const snapshot = readJson(join(path, "config.snapshot.json"));
  const decisions = readJsonl(join(path, "decisions.jsonl"));
  const orchestrate = orchestrateFacts(path, decisions);
  const start = time(run.started_at);
  const stop = time(run.ended_at) ?? time(run.updated_at) ?? now(env).getTime();
  // run.json repo is often owner/name: esp-ship and esp-orchestrate record
  // the local paths.
  const project =
    localPath(run.repo) ??
    localPath(ship?.project_dir) ??
    localPath(orchestrate?.project_dir) ??
    projectDir;
  const worktree = localPath(run.worktree) ?? localPath(ship?.worktree);
  const reuseDecisions = decisions
    .filter((d) => d["x-esp-builder-reuse"])
    .slice(-10)
    .map((d) => ({
      id: d.id,
      at: d.at,
      decision: d.decision,
      rationale: d.rationale,
      ...d["x-esp-builder-reuse"]
    }));
  return {
    dir: path,
    id: run.id ?? basename(path),
    workflow: run.workflow ?? run.skill ?? null,
    status: run.status ?? null,
    branch: run.branch ?? null,
    project,
    worktree,
    window: {
      from:
        start === null
          ? null
          : new Date(start - SLACK_MINUTES * MINUTE).toISOString(),
      to: new Date(stop + SLACK_MINUTES * MINUTE).toISOString()
    },
    budgets_used: run.budgets_used ?? null,
    ship: ship
      ? {
          track: ship.track ?? null,
          reuse: snapshot?.ship?.reuse ?? null,
          session: snapshot?.ship?.session ?? null
        }
      : null,
    milestones: milestoneFacts(state, snapshot),
    carried_failures: state?.carried_failures ?? [],
    reuse_decisions: reuseDecisions,
    orchestrate,
    probes: probeFiles(worktree ?? project)
  };
}

// Flags and stats

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

export function stats(items, soft, hard) {
  const peaks = items.map((i) => i.peak_context).sort((a, b) => a - b);
  const n = peaks.length;
  const median = !n
    ? null
    : n % 2
      ? peaks[(n - 1) / 2]
      : Math.round((peaks[n / 2 - 1] + peaks[n / 2]) / 2);
  const sum = (key) => items.reduce((a, i) => a + (i[key] ?? 0), 0);
  return {
    count: n,
    median,
    p90: percentile(peaks, 0.9),
    max: n ? peaks[n - 1] : null,
    above_soft: peaks.filter((p) => p > soft).length,
    above_hard: peaks.filter((p) => p > hard).length,
    output_tokens: sum("output_tokens"),
    cache_read_tokens: sum("cache_read_tokens")
  };
}

export function flagsOf(sessions, runs, soft, hard) {
  const flags = [];
  const add = (kind, severity, session, agent, detail) =>
    flags.push({ kind, severity, session, agent_id: agent, detail });
  for (const s of sessions) {
    for (const [a, agent] of [
      [s, null],
      ...s.subagents.map((x) => [x, x.agent_id])
    ]) {
      if (a.peak_context > hard)
        add("above_hard", "red", s.session_id, agent, `peak ${a.peak_context}`);
      else if (a.peak_context > soft)
        add(
          "above_soft",
          "orange",
          s.session_id,
          agent,
          `peak ${a.peak_context}`
        );
      // One compaction is normal; an agent that needs two had too much to do.
      if (a.compactions >= 2)
        add(
          "compacted_again",
          "orange",
          s.session_id,
          agent,
          `${a.compactions} compactions, ${a.dropped_tokens} tokens dropped`
        );
      if (a.api_error_count) {
        const sample = a.api_error_samples[0] ?? "";
        const limit = API_LIMIT.test(sample);
        add(
          limit ? "usage_limit" : "api_error",
          limit ? "red" : "orange",
          s.session_id,
          agent,
          `${a.api_error_count} API error(s)${sample ? `: ${sample}` : ""}`
        );
      }
      if (agent && a.finished === "cut")
        add("cut_subagent", "orange", s.session_id, agent, a.cut_reason);
    }
    if (s.minutes < 1)
      add("short_session", "yellow", s.session_id, null, `${s.minutes} min`);
  }
  for (const r of runs) {
    for (const m of r.milestones)
      if (m.growth !== null && m.cost !== null && m.growth > m.cost)
        add(
          "growth_above_cost",
          "orange",
          null,
          m.usage?.builder?.agent_id ?? null,
          `${r.id} ${m.id}: growth ${m.growth} > ship.reuse.cost.${m.complexity} ${m.cost}`
        );
    if (r.probes.files.length)
      add(
        "probe_files",
        "yellow",
        null,
        null,
        `${r.id}: ${r.probes.files.join(", ")}`
      );
  }
  return flags;
}

// esp-orchestrate runs

/** The first prompt of a session that started the esp-orchestrate skill. */
const STARTS_ORCHESTRATE = /\besp-orchestrate\b/;
/** The first prompt of a Desktop worker names the run it serves. */
const WORKER_PROMPT = /\bis worker \S+ of the pool\b/;

/**
 * The orchestrator and child sessions of an esp-orchestrate run `r`. A
 * session of its window that started esp-orchestrate, and is no child, is an
 * orchestrator too (the run lock is released at the end of the run). Child
 * sessions run in their own worktrees: their transcripts are found by ID in
 * any project. An ID with no transcript is listed in `missing_sessions`.
 */
function orchestrateSessions(r, windowed, env, cache) {
  const o = r.orchestrate;
  const childIds = new Set(o.child_sessions.map((c) => c.session_id));
  for (const s of windowed) {
    const prompt = s.usage.first_prompt ?? "";
    if (
      !childIds.has(s.session_id) &&
      !o.orchestrator_sessions.includes(s.session_id) &&
      STARTS_ORCHESTRATE.test(prompt) &&
      !WORKER_PROMPT.test(prompt)
    )
      o.orchestrator_sessions.push(s.session_id);
  }
  const found = [];
  o.missing_sessions = [];
  for (const id of [...o.orchestrator_sessions, ...childIds]) {
    const path = findSessionTranscript(id, {
      projectDir: r.project ?? undefined,
      env
    });
    if (!path) {
      o.missing_sessions.push(id);
      continue;
    }
    if (!cache.has(path)) cache.set(path, transcriptUsage(path));
    const usage = cache.get(path);
    if (usage) found.push({ session_id: id, usage });
  }
  return found;
}

/** Token totals of main sessions and their subagents. */
function tokenTotals(list) {
  const total = {
    sessions: list.length,
    subagents: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    peak_context: null
  };
  for (const s of list) {
    total.subagents += s.subagents.length;
    for (const a of [s, ...s.subagents]) {
      total.output_tokens += a.output_tokens ?? 0;
      total.cache_read_tokens += a.cache_read_tokens ?? 0;
      total.cache_write_tokens += a.cache_write_tokens ?? 0;
    }
    total.peak_context = Math.max(total.peak_context ?? 0, s.peak_context ?? 0);
  }
  return total;
}

/**
 * Mark the sessions of an esp-orchestrate run with their `role` and `units`,
 * and give the run its tokens: the orchestrator's apart from its children's
 * (a child's esp-ship subagents count with the child).
 */
function splitTokens(r, sessions) {
  const o = r.orchestrate;
  const children = new Map(o.child_sessions.map((c) => [c.session_id, c]));
  const orchestrators = new Set(o.orchestrator_sessions);
  const mine = { orchestrator: [], children: [] };
  for (const s of sessions) {
    if (orchestrators.has(s.session_id)) {
      s.role = "orchestrator";
      mine.orchestrator.push(s);
    } else if (children.has(s.session_id)) {
      s.role = "child";
      s.units = children.get(s.session_id).units;
      mine.children.push(s);
    }
  }
  o.tokens = {
    orchestrator: tokenTotals(mine.orchestrator),
    children: tokenTotals(mine.children)
  };
}

// collect

/** Backslashes, escaped or not, as slashes, for a comparison of paths. */
const plain = (text) => text.replace(/\\+/g, "/").toLowerCase();

/**
 * Whether the main session at `path` worked on the run in `dir`: its first
 * prompt or one of its tool calls names the run directory. A tool result does
 * not count, since a listing names every run.
 */
function worksOn(path, dir) {
  // Without the start, which a shell may write as ~ or /c/.
  const tail = plain(dir).split("/").filter(Boolean).slice(-3).join("/");
  const names = (value) => {
    const text = plain(JSON.stringify(value ?? ""));
    for (let i = text.indexOf(tail); i !== -1; i = text.indexOf(tail, i + 1))
      if (!/[a-z0-9_-]/.test(text[i + tail.length] ?? "")) return true;
    return false;
  };
  let first = true;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry.message?.content;
    if (entry.type === "user" && first) {
      first = false;
      if (names(content)) return true;
    }
    if (entry.type !== "assistant" || !Array.isArray(content)) continue;
    if (content.some((b) => b.type === "tool_use" && names(b.input)))
      return true;
  }
  return false;
}

export function cmdCollect(options, env = process.env) {
  const projectDir = resolve(
    expandHome(options["project-dir"] ?? process.cwd())
  );
  const soft = tokens(options.soft, "soft", 300000);
  const hard = tokens(options.hard, "hard", 400000);
  if (soft >= hard) throw new RetroError("--soft must be below --hard", 2);
  const withErrors = options.errors === true;
  const since = options.since ? parseDate(options.since).getTime() : null;
  const until = options.until ? parseDate(options.until, true).getTime() : null;
  const cache = new Map();
  const runs = (options["run-dir"] ?? []).map((d) =>
    readRun(d, { projectDir, env })
  );
  const found = new Map();
  const keep = (list) => list.forEach((s) => found.set(s.usage.path, s));
  // Sessions of the same project and time that worked on something else.
  const others = new Map();
  // Explicit --since and --until narrow the window of every run.
  const narrow = (a, b, pick) => (a === null ? b : b === null ? a : pick(a, b));
  for (const r of runs) {
    const projects = [...new Set([r.project, r.worktree].filter(Boolean))];
    const from = narrow(time(r.window.from), since, Math.max);
    const to = narrow(time(r.window.to), until, Math.min);
    const windowed = sessionsIn(projects, from, to, env, cache);
    const own = r.orchestrate
      ? orchestrateSessions(r, windowed, env, cache)
      : windowed.filter((s) => worksOn(s.usage.path, r.dir));
    // With no session that names the run, the window is all there is.
    r.sessions_by = own.length > 0 ? "run" : "window";
    keep(own.length > 0 ? own : windowed);
    for (const s of windowed) others.set(s.usage.path, s);
  }
  for (const id of options.session ?? []) {
    const path = findSessionTranscript(id, { projectDir, env });
    if (!path) throw new RetroError(`No transcript for session ${id}`);
    const usage = transcriptUsage(path);
    if (usage) keep([{ session_id: id, usage }]);
  }
  let from = since;
  if (!runs.length && !options.session) {
    from ??=
      until === null ? now(env).getTime() - DEFAULT_DAYS * 1440 * MINUTE : null;
    keep(sessionsIn([projectDir], from, until, env, cache));
  }
  let selected = [...found.values()];
  if (options.match)
    selected = selected.filter((s) =>
      (s.usage.first_prompt ?? "").includes(options.match)
    );
  const sessions = selected
    .map((s) => sessionEntry(s.session_id, s.usage, withErrors))
    .sort((a, b) => String(a.start).localeCompare(String(b.start)));
  for (const r of runs) if (r.orchestrate) splitTokens(r, sessions);
  const otherSessions = [...others.values()]
    .filter((s) => !found.has(s.usage.path))
    .map((s) => ({
      session_id: s.session_id,
      first_prompt: (s.usage.first_prompt ?? "").slice(0, 120),
      start: s.usage.start ?? null
    }));
  const subagents = sessions.flatMap((s) => s.subagents);
  const byType = {};
  for (const a of subagents) (byType[a.agent_type ?? "unknown"] ??= []).push(a);
  return {
    scope: {
      project_dir: projectDir,
      run_dirs: runs.map((r) => r.dir),
      sessions: options.session ?? [],
      since: from === null ? null : new Date(from).toISOString(),
      until: until === null ? null : new Date(until).toISOString(),
      match: options.match ?? null,
      soft,
      hard,
      errors: withErrors
    },
    stats: {
      main: stats(sessions, soft, hard),
      subagents: stats(subagents, soft, hard),
      by_type: Object.fromEntries(
        Object.entries(byType).map(([t, list]) => [t, stats(list, soft, hard)])
      )
    },
    flags: flagsOf(sessions, runs, soft, hard),
    sessions,
    ...(runs.length > 0 ? { other_sessions: otherSessions } : {}),
    runs
  };
}

// Markdown digest

const k = (n) =>
  n === null || n === undefined
    ? "-"
    : n >= 1e6
      ? `${(n / 1e6).toFixed(2)}M`
      : `${(n / 1000).toFixed(1)}k`;

const table = (lines, head, rows) =>
  lines.push(
    `| ${head.join(" | ")} |`,
    `|${" --- |".repeat(head.length)}`,
    ...rows.map((r) => `| ${r.join(" | ")} |`)
  );

export function toMarkdown(out) {
  const lines = [
    "# Retro Data",
    "",
    `Scope: ${out.sessions.length} main sessions, soft ${k(out.scope.soft)}, hard ${k(out.scope.hard)}${out.scope.since ? `, since ${out.scope.since}` : ""}${out.scope.run_dirs.length ? `, runs ${out.scope.run_dirs.join(", ")}` : ""}`,
    "",
    "## Flags",
    ""
  ];
  if (!out.flags.length) lines.push("None.");
  for (const f of out.flags)
    lines.push(
      `- ${f.severity.toUpperCase()} ${f.kind}: ${[f.session, f.agent_id].filter(Boolean).join(" / ")} ${f.detail ?? ""}`.trimEnd()
    );
  const groups = [
    ["main", out.stats.main],
    ["subagents", out.stats.subagents],
    ...Object.entries(out.stats.by_type)
  ];
  lines.push("", "## Peak Context", "");
  table(
    lines,
    ["Group", "Count", "Median", "p90", "Max", "> soft", "> hard"],
    groups.map(([g, s]) => [
      g,
      s.count,
      k(s.median),
      k(s.p90),
      k(s.max),
      s.above_soft,
      s.above_hard
    ])
  );
  lines.push("", "## Sessions", "");
  table(
    lines,
    "Session Agent Model Min Turns Peak Compactions Output Cache_reads Bash Errors End".split(
      " "
    ),
    out.sessions.flatMap((s) =>
      [s, ...s.subagents].map((a) => [
        s.session_id.slice(0, 8),
        a === s ? "main" : `${a.agent_type ?? "?"} ${a.agent_id.slice(0, 6)}`,
        a.model ?? "-",
        a.minutes,
        a.turns,
        k(a.peak_context),
        a.compactions,
        k(a.output_tokens),
        k(a.cache_read_tokens),
        `${Math.round(a.bash_share * 100)}%`,
        `${a.tool_error_count}/${a.api_error_count}`,
        a === s ? a.last_event : a.finished
      ])
    )
  );
  if (out.other_sessions?.length)
    lines.push(
      "",
      "## Other Sessions",
      "",
      "Active in the window of a run, but not part of it, and not counted:",
      "",
      ...out.other_sessions.map(
        (s) =>
          `- ${s.session_id.slice(0, 8)} (${s.start ?? "-"}): ${s.first_prompt.replace(/\s+/g, " ")}`
      )
    );
  for (const r of out.runs) {
    lines.push(
      "",
      `## Run ${r.id}`,
      "",
      `Status ${r.status}, window ${r.window.from} to ${r.window.to}`
    );
    for (const m of r.milestones)
      lines.push(
        `- ${m.id} (${m.complexity}, ${m.status}, ${m.attempts} attempts, reuse ${m.reuse ?? "-"}): growth ${k(m.growth)}, cost ${k(m.cost)}`
      );
    if (r.probes.files.length)
      lines.push(`- Probe files: ${r.probes.files.join(", ")}`);
    const o = r.orchestrate;
    if (o) {
      const t = o.tokens;
      const line = (name, x) =>
        `- ${name}: ${x.sessions} session(s), ${x.subagents} subagent(s), output ${k(x.output_tokens)}, cache reads ${k(x.cache_read_tokens)}, peak ${k(x.peak_context)}`;
      lines.push(
        line("Orchestrator", t.orchestrator),
        line("Children", t.children),
        `- Wake-ups: ${o.wake_ups}, events: ${o.events.total} (${o.events.unhandled} unhandled)`,
        `- Recoveries: ${o.recoveries.total} (${o.recoveries.counted} counted)${
          Object.keys(o.recoveries.by_case).length
            ? `: ${Object.entries(o.recoveries.by_case)
                .map(([c, n]) => `${c} ${n}`)
                .join(", ")}`
            : ""
        }`
      );
      if (o.missing_sessions.length)
        lines.push(`- No transcript: ${o.missing_sessions.join(", ")}`);
    }
  }
  return lines.join("\n");
}

// CLI

const USAGE = `Usage: node retro.mjs collect [options]

Measures the context, tokens, durations and errors of Claude Code main
sessions and their subagents, with the esp-ship facts of each run directory.
An esp-orchestrate run adds the sessions of its children, its tokens split
between the orchestrator and its children, its wake-ups and its recoveries.

Selection (combined; with none, the last ${DEFAULT_DAYS} days of the project):
  --run-dir <dir>        An esp-skills run directory (repeatable): the sessions that
                         worked on it, among those of its project active from
                         started_at to ended_at or updated_at, with ${SLACK_MINUTES} minutes
                         of slack. The others are listed in other_sessions
  --project-dir <dir>    Project whose sessions are read (default: cwd; for a run,
                         its run.json repo, or the ship.json or orchestrate.json
                         project_dir, when local)
  --since <date>         First day (YYYY-MM-DD) or ISO date-time
  --until <date>         Last day (YYYY-MM-DD) or ISO date-time
  --session <id>         A main session ID (repeatable)
  --match <text>         Keep only main sessions whose first prompt contains text

Options:
  --soft <tokens>        Soft peak context threshold (default 300000)
  --hard <tokens>        Hard peak context threshold (default 400000)
  --errors               List every tool error and API error (default: counts)
  --format json|md       Output format (default json)
  --help                 Show this help

Environment: CLAUDE_CONFIG_DIR (default ~/.claude) locates the transcripts.
Exit codes: 0 success, 1 failure, 2 usage error.`;

export function run(argv, env = process.env) {
  const { command, options } = parseArgs(argv);
  if (options.help || !command)
    return { output: USAGE, exitCode: command || options.help ? 0 : 2 };
  if (command !== "collect")
    throw new RetroError(`Unknown command: ${command}\n\n${USAGE}`, 2);
  const format = options.format ?? "json";
  if (!["json", "md"].includes(format))
    throw new RetroError("--format expects json or md", 2);
  const out = cmdCollect(options, env);
  return { output: format === "md" ? toMarkdown(out) : out };
}

function main() {
  try {
    const { output, exitCode = 0 } = run(process.argv.slice(2));
    const text =
      typeof output === "string" ? output : JSON.stringify(output, null, 2);
    (exitCode === 0 ? process.stdout : process.stderr).write(`${text}\n`);
    process.exitCode = exitCode;
  } catch (err) {
    const known =
      err instanceof RetroError ||
      err instanceof RunsError ||
      err.name === "ConfigError";
    process.stderr.write(
      `retro error: ${known ? err.message : (err.stack ?? err)}\n`
    );
    process.exitCode = known ? (err.exitCode ?? 1) : 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
