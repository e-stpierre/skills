// Claude Code transcripts: where they live and what they say about context
// and token use.
//
// Claude Code writes one JSONL transcript per session and per subagent while
// they run:
//   <config>/projects/<project>/<session>.jsonl                       main session
//   <config>/projects/<project>/<session>/subagents/agent-<id>.jsonl  subagent
// where <config> is CLAUDE_CONFIG_DIR or ~/.claude and <project> is the
// project directory with every non-alphanumeric character replaced by `-`.
// Each assistant line carries the `usage` of its model call. The context of
// a call is its input (uncached, cache reads, cache writes) plus its output:
// what the agent holds in its window after the call. Other harnesses write no
// such files: callers fall back to their own estimate.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Claude Code's project folder name: every non-alphanumeric character becomes `-`. */
export const projectSlug = (dir) => resolve(dir).replace(/[^A-Za-z0-9]/g, "-");

export const configDir = (env = process.env) =>
  env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export const projectsDir = (env = process.env) =>
  join(configDir(env), "projects");

export function listDirs(path) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** Projects to search: the one of `projectDir` first, then every other one. */
function projectOrder(projectDir, env) {
  const own = projectSlug(projectDir);
  return [own, ...listDirs(projectsDir(env)).filter((p) => p !== own)];
}

/** The transcript path of subagent `agentId`, or null. */
export function findTranscript(
  agentId,
  { projectDir = process.cwd(), env = process.env } = {}
) {
  if (!ID.test(String(agentId ?? ""))) return null;
  const projects = projectsDir(env);
  const file = `agent-${agentId}.jsonl`;
  for (const project of projectOrder(projectDir, env)) {
    for (const session of listDirs(join(projects, project))) {
      const path = join(projects, project, session, "subagents", file);
      if (existsSync(path)) return path;
    }
  }
  return null;
}

/** The transcript path of main session `sessionId`, or null. */
export function findSessionTranscript(
  sessionId,
  { projectDir = process.cwd(), env = process.env } = {}
) {
  if (!ID.test(String(sessionId ?? ""))) return null;
  const projects = projectsDir(env);
  for (const project of projectOrder(projectDir, env)) {
    const path = join(projects, project, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * The oldest tool call of the last message of a session that has no result
 * yet, as `{ name, at }`, or null. A later message ends the calls before it.
 */
export function pendingToolCall(path) {
  if (!path || !existsSync(path)) return null;
  let message = null;
  const calls = new Map();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"tool_') && !line.includes('"assistant"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.isSidechain) continue;
    const content = entry.message?.content;
    if (entry.type === "assistant" && entry.message?.id !== message) {
      message = entry.message?.id;
      calls.clear();
    }
    for (const block of Array.isArray(content) ? content : [])
      if (block.type === "tool_use")
        calls.set(block.id, { name: block.name, at: entry.timestamp });
      else if (block.type === "tool_result") calls.delete(block.tool_use_id);
  }
  return calls.values().next().value ?? null;
}

const int = (n) => (Number.isInteger(n) ? n : 0);

/** Context tokens of one model call's usage. */
export const contextOf = (u) =>
  int(u.input_tokens) +
  int(u.cache_creation_input_tokens) +
  int(u.cache_read_input_tokens) +
  int(u.output_tokens);

function readLines(path) {
  try {
    return readFileSync(path, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
}

/** The context tokens of the last model call in a transcript file, or null. */
export function transcriptContext(path) {
  const lines = readLines(path);
  if (!lines) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    try {
      const usage = JSON.parse(lines[i])?.message?.usage;
      if (usage && typeof usage === "object") {
        const tokens = contextOf(usage);
        if (tokens > 0) return tokens;
      }
    } catch {
      // a partial line while the agent writes: try the one before
    }
  }
  return null;
}

/** `{ tokens, path }` measured from the transcript of subagent `agentId`, or null. */
export function measuredContext(agentId, options = {}) {
  const path = findTranscript(agentId, options);
  if (!path) return null;
  const tokens = transcriptContext(path);
  return tokens === null ? null : { tokens, path };
}

/** The tool a subagent delivers its report with. */
const HANDBACK = "SubagentHandback";
/** A notice of the harness, delivered as a user message: not new work. */
const NOTICE = /^<task-notification>/;
/** How a message sent to a subagent (SendMessage) opens in its transcript. */
const HAND_OVER = /^The coordinator sent a message\b/;

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((c) =>
            typeof c === "string"
              ? c
              : typeof c?.text === "string"
                ? c.text
                : Array.isArray(c?.content)
                  ? textOf(c.content)
                  : typeof c?.content === "string"
                    ? c.content
                    : ""
          )
          .join(" ")
      : "";

/**
 * Usage of one transcript: model calls, context (first, last, peak), output,
 * cache reads and writes, tool calls by name, tool errors, API errors,
 * compactions, the context they dropped (`dropped_tokens`, so the growth of an
 * agent is its last context minus its first one, plus this), time span, the last model, the first user prompt, and the
 * points where a finished agent was handed new work (`continuations`, the
 * context at hand-over), and the last event (`last_event`: `answer`,
 * `handback`, `tool`, `tool_result`, `prompt` or `error`).
 * `ended_with_answer` is false when the transcript stops anywhere but on a
 * final answer or a delivered report, as a cut agent does. `handback` is the
 * report a subagent delivers through the SubagentHandback tool. An agent that
 * delivered one, was handed new work and then stopped without another is cut,
 * even on an answer ("I'll wait for the tests"). A streamed message that spans
 * several lines counts once. With `subagent`, the time span starts at the
 * first model call: the lines before it carry the time the session started its
 * first subagent. Returns null when the file cannot be read.
 */
export function transcriptUsage(
  path,
  { errorChars = 300, subagent = false } = {}
) {
  const lines = readLines(path);
  if (!lines) return null;
  const u = {
    path,
    turns: 0,
    first_context: null,
    last_context: 0,
    peak_context: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    tools: {},
    tool_calls: 0,
    tool_errors: [],
    api_errors: [],
    compactions: 0,
    dropped_tokens: 0,
    start: null,
    end: null,
    minutes: 0,
    model: null,
    first_prompt: null,
    continuations: [],
    last_event: null,
    ended_with_answer: false
  };
  const seen = new Set();
  const outputs = new Map();
  const toolNames = new Map();
  let assistantSeen = false;
  let last = null;
  // The context before a compaction, until the next call shows what is left.
  let compacted = null;
  // null: no report delivered yet; true: work handed over since the last one.
  let unreported = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const at = typeof r.timestamp === "string" ? r.timestamp : null;
    if (at) {
      if (!subagent || assistantSeen || r.type === "assistant") u.start ??= at;
      u.end = at;
    }
    if (r.type === "system" && r.subtype === "compact_boundary") {
      u.compactions += 1;
      compacted ??= u.last_context;
    }
    if (r.type === "assistant") {
      assistantSeen = true;
      if (r.isApiErrorMessage)
        u.api_errors.push({
          at,
          error: String(
            r.apiError ?? r.error ?? textOf(r.message?.content)
          ).slice(0, errorChars)
        });
      const m = r.message ?? {};
      const usage = m.usage ?? {};
      const id = m.id ?? `line-${u.turns}-${at}`;
      outputs.set(id, Math.max(outputs.get(id) ?? 0, int(usage.output_tokens)));
      if (!seen.has(id)) {
        seen.add(id);
        const input =
          int(usage.input_tokens) +
          int(usage.cache_creation_input_tokens) +
          int(usage.cache_read_input_tokens);
        if (input > 0) {
          if (compacted !== null)
            u.dropped_tokens += Math.max(0, compacted - input);
          compacted = null;
          u.turns += 1;
          u.first_context ??= input;
          u.model = m.model ?? u.model;
        }
        u.cache_read_tokens += int(usage.cache_read_input_tokens);
        u.cache_write_tokens += int(usage.cache_creation_input_tokens);
      }
      const ctx = contextOf({ ...usage, output_tokens: outputs.get(id) });
      if (ctx > 0) {
        u.last_context = ctx;
        u.peak_context = Math.max(u.peak_context, ctx);
      }
      const blocks = Array.isArray(m.content) ? m.content : [];
      last = r.isApiErrorMessage
        ? "error"
        : blocks.some((c) => c?.type === "tool_use")
          ? "tool"
          : blocks.some((c) => c?.type === "text" && c.text?.trim())
            ? "answer"
            : last;
      for (const c of blocks) {
        if (c?.type !== "tool_use") continue;
        u.tool_calls += 1;
        u.tools[c.name] = (u.tools[c.name] ?? 0) + 1;
        toolNames.set(c.id, {
          tool: c.name,
          input: JSON.stringify(c.input ?? {}).slice(0, 200)
        });
      }
    }
    if (r.type === "user") {
      const content = r.message?.content;
      if (Array.isArray(content))
        for (const c of content)
          if (c?.type === "tool_result" && c.is_error) {
            const call = toolNames.get(c.tool_use_id) ?? {
              tool: "?",
              input: ""
            };
            u.tool_errors.push({
              at,
              ...call,
              error: textOf(c.content).slice(0, errorChars)
            });
          }
      const isToolResult =
        Array.isArray(content) &&
        content.some((c) => c?.type === "tool_result");
      if (isToolResult) {
        const reported = content.some(
          (c) =>
            c?.type === "tool_result" &&
            !c.is_error &&
            toolNames.get(c.tool_use_id)?.tool === HANDBACK
        );
        last = reported ? "handback" : "tool_result";
        if (reported) unreported = false;
      }
      const text = isToolResult ? "" : textOf(content).trim();
      // New work for an agent that reported: Claude Code marks it as meta.
      const handedOver =
        r.isMeta && unreported === false && HAND_OVER.test(text);
      const automatic = r.isCompactSummary === true || NOTICE.test(text);
      if (!isToolResult && !automatic && (!r.isMeta || handedOver)) {
        if (text) last = "prompt";
        if (text && u.first_prompt === null)
          u.first_prompt = text.slice(0, 2000);
        // A new prompt after the agent already answered: work handed over.
        else if (text && assistantSeen) {
          u.continuations.push({ at, context: u.last_context });
          if (unreported === false) unreported = true;
        }
      }
    }
  }
  u.last_event = last;
  u.ended_with_answer =
    last === "handback" || (last === "answer" && unreported !== true);
  u.output_tokens = [...outputs.values()].reduce((a, b) => a + b, 0);
  const start = Date.parse(u.start ?? "");
  const end = Date.parse(u.end ?? "");
  if (Number.isFinite(start) && Number.isFinite(end))
    u.minutes = Math.round(((end - start) / 60000) * 10) / 10;
  return u;
}

/** Subagent transcripts of a main session: `{ agent_id, path, meta }`, meta from `agent-<id>.meta.json` when present. */
export function sessionSubagents(sessionPath) {
  const dir = join(sessionPath.replace(/\.jsonl$/, ""), "subagents");
  let files;
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  return files
    .filter((f) => /^agent-.+\.jsonl$/.test(f))
    .map((f) => {
      const agentId = f.slice("agent-".length, -".jsonl".length);
      let meta = null;
      try {
        meta = JSON.parse(
          readFileSync(join(dir, `agent-${agentId}.meta.json`), "utf8")
        );
      } catch {
        // no metadata file
      }
      return { agent_id: agentId, path: join(dir, f), meta };
    });
}

/** Main session transcripts of a project: `{ session_id, path, mtime }`. */
export function projectSessions(
  projectDir,
  { env = process.env, all = false } = {}
) {
  const projects = projectsDir(env);
  const names = all ? listDirs(projects) : [projectSlug(projectDir)];
  const out = [];
  for (const project of names) {
    let files;
    try {
      files = readdirSync(join(projects, project));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(projects, project, f);
      let mtime = null;
      try {
        mtime = statSync(path).mtime.toISOString();
      } catch {
        // removed while listing
      }
      out.push({ session_id: f.slice(0, -".jsonl".length), path, mtime });
    }
  }
  return out;
}
