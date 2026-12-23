#!/usr/bin/env node
// PostToolUse hook of Claude Code (hooks/hooks.json): the optional context
// limit of a builder, `ship.builder.limit_tokens` (null by default: the
// automatic compaction handles a long context). The hook only runs after the
// command that records the progress of a milestone (`milestone progress`, once
// per task), so other tool calls and other sessions pay nothing. Past the
// limit, it tells the builder to commit what passes and reply `partial`: a
// fresh builder then continues the milestone. It never fails a tool call: any
// error is silent, and the builder works on.

import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BUILDER = /(^|:)esp-builder$/;

/** The transcript of the subagent that made the call: `transcript_path` is the main session's. */
export const agentTranscript = (input) =>
  join(
    dirname(input.transcript_path),
    basename(input.transcript_path, ".jsonl"),
    "subagents",
    `agent-${input.agent_id}.jsonl`
  );

const thousands = (n) => `${Math.round(n / 1000)}k`;

/** The notice for a builder at `tokens` of context, or null below `limit`. */
export const contextNotice = (tokens, limit) =>
  Number.isInteger(tokens) && Number.isInteger(limit) && tokens >= limit
    ? `[esp-skills] Builder context limit reached: ${thousands(tokens)} of ${thousands(limit)} tokens (ship.builder.limit_tokens). When at most a few calls are left before the commit, finish as usual. Otherwise start no new task: commit the finished tasks with their gates passing (amend on a retry; no commit when nothing is finished), record a progress line with what is left and what stays uncommitted, then record the step and reply with "Status: partial".`
    : null;

async function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!input.agent_id || !BUILDER.test(input.agent_type ?? "")) return;
  const { loadConfig } = await import("./config.mjs");
  const limit = loadConfig({ projectDir: input.cwd }).config.ship?.builder
    ?.limit_tokens;
  if (!limit) return;
  const { transcriptContext } = await import("./lib/transcript.mjs");
  const notice = contextNotice(
    transcriptContext(agentTranscript(input)),
    limit
  );
  if (!notice) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: notice
      }
    })
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => {});
