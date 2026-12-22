#!/usr/bin/env node
// PostToolUse hook of Claude Code (hooks/hooks.json): the context limit of a
// builder. A builder cannot see its own context, and past a few hundred
// thousand tokens each call costs more and the harness may compact or stop
// it. This hook measures the context of an esp-builder from its transcript
// after each tool call, and past `ship.builder.limit_tokens` tells it to
// commit what passes and reply `partial`: a fresh builder then continues the
// milestone (see "Context Limit" in agents/esp-builder.md).
//
// It runs after the tool calls of every agent, so it reads its input and
// exits before it loads anything else unless the agent is an esp-builder. It
// never fails a tool call: any error is silent, and the builder works on.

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
    ? `[esp-skills] Builder context limit reached: ${thousands(tokens)} of ${thousands(limit)} tokens (ship.builder.limit_tokens). Follow "Context Limit" in your esp-builder instructions now: start no new task, commit what passes, record a progress line, and reply "Status: partial" (or finish, when at most a few calls are left).`
    : null;

async function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!input.agent_id || !BUILDER.test(input.agent_type ?? "")) return;
  const [{ transcriptContext }, { loadConfig }] = await Promise.all([
    import("./lib/transcript.mjs"),
    import("./config.mjs")
  ]);
  const tokens = transcriptContext(agentTranscript(input));
  if (tokens === null) return;
  const { config } = loadConfig({ projectDir: input.cwd });
  const notice = contextNotice(tokens, config.ship?.builder?.limit_tokens);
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
