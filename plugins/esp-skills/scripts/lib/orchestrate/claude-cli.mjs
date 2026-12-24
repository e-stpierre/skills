// Claude Code CLI adapter for the orchestrator: the one place that knows the
// `claude` command, its flags and its output, so a CLI change is fixed here
// only. Tests replace the command with a fake (ESP_CLAUDE_CMD).
//
// Targets Claude Code 2.1.353:
//   claude --bg --model <m> --effort <e> --permission-mode <p> --name <n>
//          --settings <file> "<prompt>"        start, prints the short ID
//   claude agents --json --all                  every session, with its state
//   claude stop <id>                            stop a background session
//   claude --desktop --resume <session-id>      open a session in Desktop
//
// A background session isolates itself by default: Edit and Write are blocked
// in a checkout until it enters a worktree of its own. A child already starts
// in the worktree the orchestrator made for it (D3), so it is started with the
// setting that turns that isolation off.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** The permission modes of the CLI, from the narrowest to the widest. */
export const PERMISSION_MODES = [
  "plan",
  "dontAsk",
  "manual",
  "acceptEdits",
  "auto",
  "bypassPermissions"
];
/** Other names of the same modes. */
const MODE_ALIASES = { default: "manual" };
/** The effort levels of the CLI. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** The states a child is reported in. */
export const CHILD_STATES = ["working", "needs-permission", "idle", "gone"];
/** The settings that turn the automatic isolation of a background session off. */
export const NO_ISOLATION_SETTINGS = { worktree: { bgIsolation: "none" } };

const TIMEOUT_MS = 60_000;
const ERROR_TAIL = 600;

export class ClaudeCliError extends Error {
  constructor(message, { kind = "other", fix = null } = {}) {
    super(message);
    this.name = "ClaudeCliError";
    this.kind = kind;
    this.fix = fix;
  }
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/**
 * The Claude command as `[file, ...prefix args]`, found once per call.
 * `ESP_CLAUDE_CMD` (a JSON array) replaces it, for tests. On Windows an npm
 * `claude.cmd` shim cannot be spawned without a shell, so its `cli.js` entry
 * point runs on this Node; the native installer's `claude.exe` runs as is.
 */
export function claudeCommand(env = process.env, platform = process.platform) {
  if (env.ESP_CLAUDE_CMD) {
    const cmd = JSON.parse(env.ESP_CLAUDE_CMD);
    if (!Array.isArray(cmd) || cmd.length === 0)
      throw new Error("ESP_CLAUDE_CMD must be a non-empty JSON array");
    return cmd.map(String);
  }
  if (platform === "win32") {
    for (const dir of String(env.PATH ?? env.Path ?? "").split(delimiter)) {
      if (!dir) continue;
      if (existsSync(join(dir, "claude.exe"))) return [join(dir, "claude.exe")];
      if (!existsSync(join(dir, "claude.cmd"))) continue;
      const entry = join(
        dir,
        "node_modules",
        "@anthropic-ai",
        "claude-code",
        "cli.js"
      );
      if (existsSync(entry)) return [process.execPath, entry];
    }
  }
  return ["claude"];
}

/**
 * Run `claude <args>` in `cwd` with no shell, so no argument is ever quoted
 * by hand. Returns `{ code, stdout, stderr, error }`.
 */
export function runClaude(args, { cwd, env = process.env } = {}) {
  const [file, ...prefix] = claudeCommand(env);
  const res = spawnSync(file, [...prefix, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024
  });
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ?? null
  };
}

/** The end of the output of a failed call, for an error message. */
function failureText(res) {
  const text = (
    res.error?.message ||
    `${res.stderr}\n${res.stdout}`.trim() ||
    `exited with ${res.code}`
  ).trim();
  return text.length > ERROR_TAIL ? `...${text.slice(-ERROR_TAIL)}` : text;
}

// ---------------------------------------------------------------------------
// Permission modes
// ---------------------------------------------------------------------------

/** The canonical name of a permission mode, or null when it is unknown. */
export function permissionMode(value) {
  const mode = MODE_ALIASES[value] ?? value;
  return PERMISSION_MODES.includes(mode) ? mode : null;
}

/**
 * The permission mode of a child: the one asked for, unless it is wider than
 * the orchestrator's, which it then gets instead. A child never gets wider
 * permissions than the orchestrator. Returns `{ mode, narrowed }`.
 */
export function childPermissionMode(orchestrator, requested = null) {
  const top = permissionMode(orchestrator);
  if (!top)
    throw new ClaudeCliError(
      `Unknown permission mode of the orchestrator: ${orchestrator} (expected ${PERMISSION_MODES.join(", ")})`,
      { kind: "usage" }
    );
  if (requested === null || requested === undefined)
    return { mode: top, narrowed: false };
  const asked = permissionMode(requested);
  if (!asked)
    throw new ClaudeCliError(
      `Unknown permission mode: ${requested} (expected ${PERMISSION_MODES.join(", ")})`,
      { kind: "usage" }
    );
  return PERMISSION_MODES.indexOf(asked) > PERMISSION_MODES.indexOf(top)
    ? { mode: top, narrowed: true }
    : { mode: asked, narrowed: false };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

/** The arguments that start a background child; the prompt comes last. */
export function startArgs({
  model,
  effort,
  name,
  permissionMode: mode,
  settings,
  prompt
}) {
  const args = ["--bg"];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  args.push("--permission-mode", mode);
  if (name) args.push("--name", name);
  if (settings) args.push("--settings", settings);
  args.push(prompt);
  return args;
}

/** Whether a failed start was refused because the folder is not trusted. */
export const isUntrusted = (text) =>
  /workspace (?:is )?not trusted|not been trusted|untrusted (?:folder|workspace)|trust (?:dialog|prompt)/i.test(
    String(text ?? "")
  );

/**
 * The short ID that `claude --bg` prints: the last token of its output that
 * looks like one (hexadecimal with a digit, at least 6 characters, or a
 * session UUID), so a word such as "decade" is never taken for it.
 */
export function parseStartId(stdout) {
  const tokens =
    String(stdout ?? "").match(
      /\b(?=[0-9a-f-]*\d)[0-9a-f]{6,}(?:-[0-9a-f]{4,})*\b/gi
    ) ?? [];
  return tokens.at(-1) ?? null;
}

/**
 * Start a background child in `cwd`. Returns `{ id, args }`. An untrusted
 * folder fails with the one command that fixes it: trusting the main
 * checkout of the repository (`repoDir`) covers all its worktrees.
 */
export function startBackground(options, { cwd, repoDir, env } = {}) {
  const args = startArgs(options);
  const res = runClaude(args, { cwd, env });
  const output = `${res.stdout}\n${res.stderr}`;
  if (res.code !== 0 || res.error) {
    if (isUntrusted(output)) {
      const fix = `cd ${shellPath(repoDir ?? cwd)} && claude`;
      throw new ClaudeCliError(
        `Claude Code does not trust ${repoDir ?? cwd}, so the child did not start. Run once, accept the trust prompt, then exit: ${fix}`,
        { kind: "untrusted", fix }
      );
    }
    throw new ClaudeCliError(
      `claude --bg failed: ${failureText(res)}`,
      res.error?.code === "ENOENT"
        ? {
            kind: "missing",
            fix: "install Claude Code: https://code.claude.com/docs/en/setup"
          }
        : {}
    );
  }
  const id = parseStartId(res.stdout);
  if (!id)
    throw new ClaudeCliError(
      `claude --bg printed no session ID: ${failureText(res)}`
    );
  return { id, args };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Every session the CLI knows: `claude agents --json --all`. */
export function listSessions(env = process.env) {
  const res = runClaude(["agents", "--json", "--all"], { env });
  if (res.code !== 0 || res.error)
    throw new ClaudeCliError(
      `claude agents --json --all failed: ${failureText(res)}`
    );
  let list;
  try {
    list = JSON.parse(res.stdout);
  } catch {
    throw new ClaudeCliError(
      `claude agents --json --all printed no JSON: ${failureText(res)}`
    );
  }
  if (!Array.isArray(list))
    throw new ClaudeCliError("claude agents --json --all: expected a list");
  return list;
}

/** How event texts name a child: its short ID, else "of worker W<n>" (Desktop). */
export const childLabel = (child) =>
  child?.id ?? `of worker ${child?.worker ?? "?"}`;

/** How event keys name a child: its short ID, else its worker and attempt. */
export const childKey = (child) =>
  child?.id ?? `${child?.worker ?? "?"}@${child?.attempt ?? "?"}`;

/** The session of a child in a list: by its short ID, else its session ID. */
export function findSession(list, { id, sessionId } = {}) {
  return (
    list.find((s) => id && s.id === id) ??
    list.find((s) => sessionId && s.sessionId === sessionId) ??
    list.find((s) => id && String(s.sessionId ?? "").startsWith(id)) ??
    null
  );
}

const ENDED = /^(?:done|stopped|killed|exited|ended|failed|error|crashed)$/i;
const PERMISSION =
  /permission|approval|needs[-_ ]?input|waiting[-_ ]?(?:for[-_ ]?)?(?:input|user)|blocked/i;

/**
 * What a session of `claude agents` is doing: `working`, `needs-permission`
 * (a prompt waits for the owner), `idle` (its turn ended, it takes a
 * message) or `gone` (not listed, ended, or its process is dead). `state` is
 * not a completion signal: a child that reported may still show `working`
 * with `status: idle`, so the status wins over the state.
 */
export function mapState(session) {
  if (!session) return "gone";
  const state = String(session.state ?? "");
  const status = String(session.status ?? "");
  if (ENDED.test(state) || ENDED.test(status)) return "gone";
  if (PERMISSION.test(status) || PERMISSION.test(state))
    return "needs-permission";
  if (/^idle$/i.test(status)) return "idle";
  if (/^(?:busy|working|running)$/i.test(status)) return "working";
  if (/^(?:working|running|busy)$/i.test(state)) return "working";
  if (/^idle$/i.test(state)) return "idle";
  return "working";
}

/** Stop a background session. A session already gone is not an error. */
export function stopSession(id, env = process.env) {
  const res = runClaude(["stop", id], { env });
  if (res.code !== 0 || res.error) {
    const text = failureText(res);
    if (/not found|no (?:such )?session|not running|already/i.test(text))
      return { stopped: false, reason: text };
    throw new ClaudeCliError(`claude stop ${id} failed: ${text}`);
  }
  return { stopped: true, reason: null };
}

/** One path for a POSIX shell, with forward slashes. */
function shellPath(path) {
  const text = String(path).replace(/\\/g, "/");
  if (/^[A-Za-z0-9_/.,:=@%+-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** The command that opens a session in the Desktop app. */
export const openCommand = (sessionId) =>
  `claude --desktop --resume ${shellPath(sessionId)}`;

/**
 * The commands that show the child of a unit: attach to a background session,
 * read its output, open it in Desktop. A worker is already in Desktop.
 */
export function childCommands(unit, child) {
  if (!child) return [];
  const desktop = child.session_id
    ? openCommand(child.session_id)
    : `child open ${unit}`;
  return child.launcher === "background" && child.id
    ? [`claude attach ${child.id}`, `claude logs ${child.id}`, desktop]
    : [desktop];
}
