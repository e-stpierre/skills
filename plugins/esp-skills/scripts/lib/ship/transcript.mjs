/**
 * Measured context of a subagent from the transcript Claude Code writes as
 * it runs: `<config>/projects/<project>/<session>/subagents/agent-<id>.jsonl`,
 * where `<config>` is `CLAUDE_CONFIG_DIR` or `~/.claude`. The usage of the
 * last model call is the subagent's context when it stopped. Other harnesses
 * write no such file: the callers then fall back to their estimate.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Claude Code's project folder name: every non-alphanumeric character becomes `-`. */
export const projectSlug = (dir) => resolve(dir).replace(/[^A-Za-z0-9]/g, "-");

const configDir = (env) => env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

function dirs(path) {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** The transcript path of agent `agentId`, or null. Looks in the project of `projectDir` first, then in every project. */
export function findTranscript(
  agentId,
  { projectDir = process.cwd(), env = process.env } = {}
) {
  if (!AGENT_ID.test(String(agentId ?? ""))) return null;
  const projects = join(configDir(env), "projects");
  const file = `agent-${agentId}.jsonl`;
  const inProject = (project) => {
    for (const session of dirs(join(projects, project))) {
      const path = join(projects, project, session, "subagents", file);
      if (existsSync(path)) return path;
    }
    return null;
  };
  const own = projectSlug(projectDir);
  const first = inProject(own);
  if (first) return first;
  for (const project of dirs(projects)) {
    if (project === own) continue;
    const path = inProject(project);
    if (path) return path;
  }
  return null;
}

const contextOf = (u) =>
  [
    u.input_tokens,
    u.cache_creation_input_tokens,
    u.cache_read_input_tokens,
    u.output_tokens
  ].reduce((sum, n) => sum + (Number.isInteger(n) ? n : 0), 0);

/** The context tokens of the last model call in a transcript file, or null. */
export function transcriptContext(path) {
  let lines;
  try {
    lines = readFileSync(path, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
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

/** `{ tokens, path }` measured from the transcript of `agentId`, or null. */
export function measuredContext(agentId, options = {}) {
  const path = findTranscript(agentId, options);
  if (!path) return null;
  const tokens = transcriptContext(path);
  return tokens === null ? null : { tokens, path };
}
