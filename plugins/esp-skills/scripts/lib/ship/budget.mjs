// Context budgets and token telemetry of an esp-ship run.
//
// - Agent usage: the context and tokens of a builder or verifier, measured
//   from its Claude Code transcript when the milestone records it, kept in
//   state.json (`milestones.<id>.usage`) and summed into run.json
//   `budgets_used`, so a budget check needs no transcript parsing.
// - Learned cost: the median context growth of the milestones this run
//   measured, which raises the configured `ship.reuse.cost` when the real
//   milestones cost more.
// - Session budget: the context of the main session, measured from its own
//   transcript (`--session-id`), against `ship.session.limit_tokens`: past
//   it, `next` returns `pause` and a fresh session resumes the run.
// - Probes: throwaway `zz-*` files a killed builder left in the tree.
//
// Without transcripts (another harness, an unknown ID) every measure is null
// and the callers keep their estimates.

import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { cmdUpdate, now } from "../../runs.mjs";
import { lines, tryGit, updateState as updateShipState } from "./state.mjs";
import {
  findTranscript,
  measuredSessionContext,
  transcriptUsage
} from "./transcript.mjs";

export const SESSION_DEFAULTS = { limit_tokens: 350000, step_tokens: 25000 };

/** Compact usage of subagent `agentId` from its transcript, or null. */
export function agentUsage(agentId, { projectDir, env = process.env } = {}) {
  const path = agentId ? findTranscript(agentId, { projectDir, env }) : null;
  const u = path ? transcriptUsage(path, { subagent: true }) : null;
  if (!u || u.turns === 0) return null;
  return {
    agent_id: agentId,
    first_context: u.first_context,
    end_context: u.last_context,
    peak_context: u.peak_context,
    output_tokens: u.output_tokens,
    cache_read_tokens: u.cache_read_tokens,
    minutes: u.minutes
  };
}

/**
 * The builder usage of one run of milestone `id`: its growth is the context
 * it added for this milestone, from its first call (a fresh builder) or from
 * the context it had when it was handed this milestone (a continued one).
 */
export function builderRunUsage(usage, { continued, previousEnd, complexity }) {
  if (!usage) return null;
  const start =
    continued && Number.isInteger(previousEnd)
      ? previousEnd
      : usage.first_context;
  const { first_context: _first, ...rest } = usage;
  return {
    ...rest,
    continued,
    complexity,
    start_context: start,
    growth: Math.max(0, usage.end_context - start)
  };
}

/**
 * Set the `role` usage of milestone `m`. The usage of a different agent (a
 * retry with a fresh builder or verifier) moves to `usage.earlier`, so the run
 * budgets still count it.
 */
export function setAgentUsage(m, role, usage) {
  const prev = m.usage?.[role];
  const earlier = [...(m.usage?.earlier ?? [])];
  if (prev?.agent_id && prev.agent_id !== usage.agent_id)
    earlier.push({ role, ...prev });
  m.usage = {
    ...m.usage,
    [role]: usage,
    ...(earlier.length ? { earlier } : {})
  };
}

const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

/**
 * Median context growth of the builder runs this run measured for
 * `complexity`, or null when none was measured.
 */
export function learnedCost(state, complexity) {
  const growths = Object.values(state.milestones ?? {})
    .map((m) => m.usage?.builder)
    .filter(
      (b) =>
        Number.isInteger(b?.growth) &&
        b.growth > 0 &&
        (b.complexity ?? "medium") === complexity
    )
    .map((b) => b.growth);
  return median(growths);
}

/** run.json budgets_used from the usage recorded in state.json and ship.json. */
export function runBudgets(state, ship) {
  const out = {};
  const byAgent = (role) => {
    const agents = new Map();
    for (const m of Object.values(state?.milestones ?? {})) {
      const earlier = (m.usage?.earlier ?? []).filter((e) => e.role === role);
      for (const u of [...earlier, m.usage?.[role]]) {
        if (!u?.agent_id) continue;
        const prev = agents.get(u.agent_id);
        // A continued agent reports its totals so far: keep the latest.
        if (!prev || (u.output_tokens ?? 0) >= (prev.output_tokens ?? 0))
          agents.set(u.agent_id, u);
      }
    }
    return [...agents.values()];
  };
  for (const role of ["builder", "verifier"]) {
    const agents = byAgent(role);
    if (agents.length === 0) continue;
    out[`peak_context.${role}`] = Math.max(
      ...agents.map((u) => u.peak_context ?? 0)
    );
    out[`output_tokens.${role}`] = agents.reduce(
      (sum, u) => sum + (u.output_tokens ?? 0),
      0
    );
    if (role === "builder")
      out["cache_read_tokens.builder"] = agents.reduce(
        (sum, u) => sum + (u.cache_read_tokens ?? 0),
        0
      );
  }
  const session = ship?.session_usage?.peak_context;
  if (Number.isInteger(session)) out["peak_context.session"] = session;
  return out;
}

/** Write the budgets into run.json, when the run has one. */
export function writeRunBudgets(dir, budgets, env = process.env) {
  const pairs = Object.entries(budgets).map(([k, v]) => `${k}=${v}`);
  if (pairs.length === 0 || !existsSync(join(dir, "run.json"))) return;
  cmdUpdate({ "run-dir": dir, budget: pairs }, env);
}

export function sessionSettings(config) {
  const s = config?.ship?.session ?? {};
  return {
    limit_tokens: s.limit_tokens ?? SESSION_DEFAULTS.limit_tokens,
    step_tokens: s.step_tokens ?? SESSION_DEFAULTS.step_tokens
  };
}

/**
 * Main session budget (pure): pause when the measured context plus the cost
 * of one more step passes the limit. An unmeasured session continues.
 */
export function sessionDecision({ used, limit, step }) {
  if (!Number.isInteger(used))
    return {
      action: "continue",
      used: null,
      used_source: "none",
      limit,
      step
    };
  const over = used + step > limit;
  return {
    action: over ? "pause" : "continue",
    used,
    used_source: "transcript",
    limit,
    step,
    reason: over
      ? `session context ${used} + ${step} for the next step > ${limit} ship.session.limit_tokens: resume in a fresh session`
      : `session context ${used} + ${step} <= ${limit}`
  };
}

/** Measure main session `sessionId` and decide. */
export function sessionBudget(
  config,
  { sessionId, projectDir, env = process.env } = {}
) {
  const { limit_tokens: limit, step_tokens: step } = sessionSettings(config);
  const measured = sessionId
    ? measuredSessionContext(sessionId, { projectDir, env })
    : null;
  return {
    session_id: sessionId ?? null,
    ...sessionDecision({ used: measured?.tokens ?? null, limit, step })
  };
}

/**
 * Measure main session `sessionId` and decide; a measured session is recorded
 * in ship.json `session_usage` and, with the milestone state `milestones`
 * (or null), in run.json `budgets_used`.
 */
export function recordSessionUsage(
  dir,
  { config, sessionId, projectDir, milestones = null, env = process.env }
) {
  const session = sessionBudget(config, { sessionId, projectDir, env });
  if (!Number.isInteger(session.used) || !existsSync(join(dir, "ship.json")))
    return session;
  const ship = updateShipState(
    dir,
    (s) => {
      s.session_usage = {
        session_id: sessionId,
        context: session.used,
        peak_context: Math.max(
          session.used,
          s.session_usage?.peak_context ?? 0
        ),
        limit: session.limit,
        at: now(env).toISOString()
      };
    },
    env
  );
  writeRunBudgets(dir, runBudgets(milestones, ship), env);
  return session;
}

export const PROBE_PREFIX = "zz-";

/**
 * Remove the untracked `zz-*` probe files of the working tree `cwd`, and list
 * the other untracked files. A tree that is not a git checkout is left alone.
 */
export function cleanProbes(cwd) {
  const out = tryGit(["ls-files", "--others", "--exclude-standard"], cwd);
  if (out === null) return { removed: [], untracked: [] };
  const removed = [];
  const untracked = [];
  for (const file of lines(out)) {
    if (basename(file).startsWith(PROBE_PREFIX)) {
      try {
        rmSync(join(cwd, file), { force: true });
        removed.push(file);
      } catch {
        untracked.push(file);
      }
    } else untracked.push(file);
  }
  return { removed, untracked };
}
