// Context budgets and token telemetry of an esp-ship run.
//
// - Agent usage: the context and tokens of a builder or verifier, measured
//   from its Claude Code transcript when the milestone records it, kept in
//   state.json (`milestones.<id>.usage`) and summed into run.json
//   `budgets_used`, so a budget check needs no transcript parsing.
// - Learned cost: the median context growth of the milestones this run
//   measured, which raises the configured `ship.reuse.cost` when the real
//   milestones cost more.
// - Probes: throwaway `zz-*` files a killed builder left in the tree.
//
// Without transcripts (another harness, an unknown ID) every measure is null
// and the callers keep their estimates.

import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { cmdUpdate } from "../../runs.mjs";
import { lines, tryGit } from "./state.mjs";
import { findTranscript, transcriptUsage } from "./transcript.mjs";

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
    compactions: u.compactions,
    dropped_tokens: u.dropped_tokens,
    output_tokens: u.output_tokens,
    cache_read_tokens: u.cache_read_tokens,
    minutes: u.minutes
  };
}

/**
 * The builder usage of one run of milestone `id`: its growth is the context
 * it added for this milestone, from its first call (a fresh builder) or from
 * the context it had when it was handed this milestone (a continued one),
 * plus what the compactions in between dropped. `compactions` and
 * `dropped_tokens` count this milestone only; `totals` holds those of the
 * agent, which the next milestone of a continued builder starts from.
 */
export function builderRunUsage(
  usage,
  { continued, previousEnd, previousTotals, complexity }
) {
  if (!usage) return null;
  const totals = {
    compactions: usage.compactions ?? 0,
    dropped_tokens: usage.dropped_tokens ?? 0
  };
  const since = (key) =>
    Math.max(
      0,
      totals[key] - ((continued ? previousTotals?.[key] : null) ?? 0)
    );
  const dropped = since("dropped_tokens");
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
    compactions: since("compactions"),
    dropped_tokens: dropped,
    totals,
    growth: Math.max(0, usage.end_context - start + dropped)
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

/** run.json budgets_used from the usage recorded in state.json. */
export function runBudgets(state) {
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
  return out;
}

/** Write the budgets into run.json, when the run has one. */
export function writeRunBudgets(dir, budgets, env = process.env) {
  const pairs = Object.entries(budgets).map(([k, v]) => `${k}=${v}`);
  if (pairs.length === 0 || !existsSync(join(dir, "run.json"))) return;
  cmdUpdate({ "run-dir": dir, budget: pairs }, env);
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
