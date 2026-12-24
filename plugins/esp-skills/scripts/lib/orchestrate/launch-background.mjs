// esp-orchestrate background launcher: start, watch, stop and open the
// children that run as background Claude Code sessions.
//
// `child start <unit>` makes the worktree of the unit (D3): its branch, from
// the latest base when the branch is new, under worktrees.root, set up by
// worktree-setup.mjs. It writes the brief (brief-child.mjs) and starts the
// child inside the worktree with the model, effort, name and permission mode
// of the unit, never wider than the orchestrator's, and with the automatic
// isolation of background sessions off, since the child already has its own
// worktree. The child is recorded on the unit entry of orchestrate.json
// (`child`), with the attempt number its brief carries.
//
// `child state` maps what the CLI reports to working, needs-permission, idle
// or gone; `child stop` stops the session and keeps its conversation; `child
// open` prints the command that opens it in Desktop. Every call to `claude`
// goes through claude-cli.mjs.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { now } from "../../runs.mjs";
import { replaceFile } from "../replace-file.mjs";
import { worktreesRootOf } from "../roots.mjs";
import { configOf, runDirOf, stringOption } from "../ship/state.mjs";
import { defaultBranchOf } from "../ship/workspace.mjs";
import { CHILD_KINDS, writeChildBrief } from "./brief-child.mjs";
import {
  childPermissionMode,
  ClaudeCliError,
  EFFORTS,
  findSession,
  listSessions,
  mapState,
  NO_ISOLATION_SETTINGS,
  childCommands,
  openCommand,
  startBackground,
  stopSession
} from "./claude-cli.mjs";
import {
  OrchestrateError,
  readGraph,
  readState,
  updateState
} from "./state.mjs";
import {
  indexFacts,
  isWaitUnit,
  releasedPackages,
  unitRunDir
} from "./units.mjs";

export const LAUNCHER = "background";
export const CHILD_COMMANDS = ["start", "state", "stop", "open"];
/** The options the child commands read, for the parser of orchestrate.mjs. */
export const CHILD_OPTIONS = [
  "base",
  "effort",
  "model",
  "name",
  "permission-mode",
  "unit"
];
/** Kinds whose child works on a branch of its own. */
const BRANCH_KINDS = ["ship", "plan", "fix"];
/** Unit statuses a new child never starts from. */
const LANDED = ["merged", "done"];
const NAME_MAX = 60;
export const SETUP_SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "worktree-setup.mjs"
);

const slash = (path) => String(path).replace(/\\/g, "/");

function short(value, max) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

const slug = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Turn a CLI failure into the error of the orchestrator, with its fix. */
function cliError(err) {
  if (!(err instanceof ClaudeCliError)) return err;
  const out = new OrchestrateError(err.message, err.kind === "usage" ? 2 : 1);
  out.fix = err.fix;
  out.kind = err.kind;
  return out;
}

export function withCli(fn) {
  try {
    return fn();
  } catch (err) {
    throw cliError(err);
  }
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

function git(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  if (res.status !== 0)
    throw new OrchestrateError(
      `git ${args.join(" ")} failed in ${cwd}: ${(res.stderr || res.error?.message || "").trim()}`
    );
  return res.stdout;
}

function tryGit(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  return res.status === 0 ? res.stdout : null;
}

const refExists = (repo, ref) =>
  tryGit(["rev-parse", "--verify", "--quiet", ref], repo) !== null;
const hasOrigin = (repo) =>
  tryGit(["remote", "get-url", "origin"], repo) !== null;

/** origin/<base> after a fetch, else the local <base>. */
function latestBase(repo, base) {
  if (hasOrigin(repo)) {
    tryGit(["fetch", "--quiet", "origin", base], repo);
    if (refExists(repo, `refs/remotes/origin/${base}`)) return `origin/${base}`;
  }
  if (refExists(repo, `refs/heads/${base}`)) return base;
  throw new OrchestrateError(`No branch ${base} in ${repo} or on its origin`);
}

/** Whether `path` is the root of a worktree of `repo`, and its branch. */
function existingWorktree(path, repo) {
  if (!existsSync(path)) return null;
  const top = tryGit(["rev-parse", "--show-toplevel"], path)?.trim();
  const common = tryGit(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    path
  )?.trim();
  const repoCommon = git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    repo
  ).trim();
  if (
    !top ||
    resolve(top) !== resolve(path) ||
    resolve(common ?? "") !== resolve(repoCommon)
  )
    throw new OrchestrateError(
      `${path} exists and is not a worktree of ${repo}: move it away, then start the unit again`
    );
  const branch =
    tryGit(["symbolic-ref", "--short", "-q", "HEAD"], path)?.trim() || null;
  return { branch };
}

/**
 * Make the worktree of a unit, or reuse the one an earlier child left: on its
 * branch (local, from origin, or new from the latest base), else detached at
 * the latest base. Returns `{ path, branch, from, reused }`.
 */
export function ensureWorktree({ repo, path, branch, base }) {
  const found = existingWorktree(path, repo);
  if (found) {
    if (branch && found.branch === null && clean(path)) {
      // Detached by freeBranch when a worker took the unit: take it back.
      git(["switch", "--quiet", branch], path);
      return { path, branch, from: null, reused: true };
    }
    if (branch && found.branch !== branch)
      throw new OrchestrateError(
        `The worktree ${path} is on ${found.branch ?? "a detached HEAD"}, not ${branch}: remove it, then start the unit again`
      );
    return { path, branch: found.branch, from: null, reused: true };
  }
  mkdirSync(dirname(path), { recursive: true });
  if (!branch) {
    const from = latestBase(repo, base);
    git(["worktree", "add", "--detach", path, from], repo);
    return { path, branch: null, from, reused: false };
  }
  if (refExists(repo, `refs/heads/${branch}`)) {
    git(["worktree", "add", path, branch], repo);
    return { path, branch, from: branch, reused: false };
  }
  if (hasOrigin(repo)) {
    tryGit(["fetch", "--quiet", "origin", branch], repo);
    if (refExists(repo, `refs/remotes/origin/${branch}`)) {
      git(
        ["worktree", "add", "--track", "-b", branch, path, `origin/${branch}`],
        repo
      );
      return { path, branch, from: `origin/${branch}`, reused: false };
    }
  }
  const from = latestBase(repo, base);
  git(["worktree", "add", "--no-track", "-b", branch, path, from], repo);
  return { path, branch, from, reused: false };
}

/** Whether a worktree has no uncommitted files (false when git status fails). */
function clean(path) {
  const status = tryGit(["status", "--porcelain"], path);
  return status !== null && status.trim() === "";
}

/**
 * Where the children of the units that do not run left their worktrees, but for
 * the unit `id`. One of them may still hold a branch another unit needs: a fix
 * works on the branch of the unit it unblocks, and that unit resumes on it.
 */
export const leftWorktrees = (state, id) => [
  ...new Set(
    Object.entries(state.units)
      .filter(([other, e]) => other !== id && e?.status !== "running")
      .map(([, e]) => e?.child?.worktree)
      .filter(Boolean)
  )
];

/**
 * Free a branch for the worktree `target`: a pool worker's worktree, or one of
 * the `paths` (worktrees of background children), that is not the target
 * and still has the branch checked out (left there by a clear, a refused
 * call, a lost worker or an earlier background child) is detached when it is
 * clean, so git lets another worktree take the branch. A dirty one is a clear
 * error. Returns the worker IDs and the paths detached.
 */
export function freeBranch(state, branch, target, paths = []) {
  if (!branch) return [];
  const detached = [];
  const holders = [
    ...(state.pool?.workers ?? []).map((w) => ({
      path: w.worktree,
      id: w.id,
      label: `worker ${w.id}`
    })),
    ...paths.map((p) => ({
      path: p,
      id: slash(p),
      label: "a background child"
    }))
  ];
  for (const h of holders) {
    if (!h.path || !existsSync(h.path)) continue;
    if (target && resolve(h.path) === resolve(target)) continue;
    const on =
      tryGit(["symbolic-ref", "--short", "-q", "HEAD"], h.path)?.trim() || null;
    if (on !== branch) continue;
    const status = tryGit(["status", "--porcelain"], h.path);
    if (status === null || status.trim() !== "")
      throw new OrchestrateError(
        `Branch ${branch} is checked out in ${slash(h.path)} (${h.label}), which has ${status === null ? "a git status that failed" : "uncommitted files"}: commit or discard them there, then start the unit again`
      );
    git(["switch", "--quiet", "--detach"], h.path);
    detached.push(h.id);
  }
  return detached;
}

/**
 * Run the worktree setup (worktree-setup.mjs) in the worktree. It reads the
 * setup of the latest base, since an earlier unit of the run may have merged
 * it after the config was frozen.
 */
function setupChildWorktree({ worktree, repo, base, runDir, env }) {
  const res = spawnSync(
    process.execPath,
    [
      SETUP_SCRIPT,
      "--worktree",
      worktree,
      "--project-dir",
      repo,
      "--run-dir",
      runDir,
      "--config-ref",
      latestBase(repo, base)
    ],
    { encoding: "utf8", env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
  );
  let out = null;
  try {
    out = JSON.parse(res.stdout);
  } catch {
    // No JSON: a usage error or a crash; stderr tells.
  }
  if (res.status === 0 && out?.status === "done")
    return {
      status: "done",
      copied: out.copied?.length ?? 0,
      linked: out.linked?.length ?? 0,
      commands: out.commands?.length ?? 0
    };
  const message =
    out?.error?.message ??
    (res.stderr.trim() || `worktree-setup exited with ${res.status}`);
  throw new OrchestrateError(
    `Worktree setup failed in ${worktree}: ${short(message, 500)}${out?.error?.log ? ` (full output: ${out.error.log})` : ""}. The worktree is kept: fix the cause and start the unit again, which continues the setup`
  );
}

// ---------------------------------------------------------------------------
// The unit and its child
// ---------------------------------------------------------------------------

export function loadUnit(options, id, command) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  if (!graph)
    throw new OrchestrateError(
      `No graph.json in ${dir}: run "orchestrate.mjs intake --record" first`
    );
  if (!id) throw new OrchestrateError(`child ${command} needs a unit ID`, 2);
  const unit = graph.units.find((u) => u.id === id);
  if (!unit)
    throw new OrchestrateError(
      `Unknown unit ${id} (units: ${graph.units.map((u) => u.id).join(", ")})`
    );
  return { dir, state, graph, unit, entry: state.units[id] ?? null };
}

/** The recorded background child of a unit, or a clear error. */
function recordedChild(entry, id) {
  const child = entry?.child;
  if (!child)
    throw new OrchestrateError(`Unit ${id} has no child: start it first`);
  if (child.launcher !== LAUNCHER)
    throw new OrchestrateError(
      `The child of unit ${id} was started by the ${child.launcher} launcher, not the background one`
    );
  return child;
}

/** The live session of a recorded child, and its state. */
export function sessionOf(child, env) {
  const session = findSession(listSessions(env), {
    id: child.id,
    sessionId: child.session_id
  });
  return { session, state: mapState(session) };
}

/**
 * Refuse a second child while the first one lives. One that is idle after its
 * unit was recorded ended its work: it is stopped, so a fresh one can start.
 */
export function endRecordedChild(entry, id, env) {
  const live = withCli(() => sessionOf(entry.child, env));
  if (live.state === "gone") return;
  if (live.state === "idle" && entry.status !== "running") {
    withCli(() => stopSession(entry.child.id, env));
    return;
  }
  throw new OrchestrateError(
    `Unit ${id} already has a live child (${entry.child.id}, ${live.state}): stop it first with "child stop ${id}", or wait for its report`
  );
}

/**
 * The model and effort of a child: the options, else the unit's own, else
 * orchestrate.models for its kind, else for ship. A last attempt takes
 * orchestrate.models.last_attempt over all of them. Claude Code has no
 * `minimal` effort: it becomes `low`.
 */
export function modelOf(unit, config, given, entry = null) {
  const models = config.orchestrate?.models ?? {};
  const options =
    entry?.last_attempt && models.last_attempt ? models.last_attempt : given;
  const fromConfig = models[unit.kind] ?? models.ship ?? {};
  const model =
    stringOption(options.model) ?? unit.model ?? fromConfig.model ?? null;
  let effort =
    stringOption(options.effort) ?? unit.effort ?? fromConfig.effort ?? null;
  if (effort === "minimal") effort = "low";
  if (effort !== null && !EFFORTS.includes(effort))
    throw new OrchestrateError(
      `--effort must be one of ${EFFORTS.join(", ")}`,
      2
    );
  return { model, effort };
}

/** The branch a unit's child works on, or null for a detached worktree. */
export function branchOf(unit, dir) {
  if (unit.settings?.branch) return unit.settings.branch;
  if (!BRANCH_KINDS.includes(unit.kind)) return null;
  return `orchestrate/${slug(basename(dir))}-${slug(unit.id)}`;
}

/** The worktree of a unit, under the worktrees root of its checkout `repo`. */
export const worktreePathOf = (config, dir, unit, repo) =>
  join(
    worktreesRootOf(config, repo),
    `${slug(basename(dir))}-${slug(unit.id)}`
  );

/** Whether a ship run of the unit already started, so the child resumes it. */
export function startedRun(unit, dir) {
  if (unit.kind === "investigate" || unit.kind === "plan") return false;
  if (unit.kind === "fix" && unit.settings?.branch) return false;
  const runPath = unit.run_dir ?? unitRunDir(dir, unit.id);
  return existsSync(join(runPath, "ship.json"));
}

/**
 * The open pull request a child takes over: on a ship unit, the one recorded
 * when no esp-ship run of it exists (`resume` false); on an await-pr unit,
 * the one its wait found, resumed or not (its brief adopts it either way).
 */
export const openPrOf = (unit, entry, resume) =>
  unit.kind === "await-pr" || (!resume && unit.kind === "ship")
    ? (entry?.pr ?? null)
    : null;

/** The settings file that turns the isolation of background sessions off. */
function settingsFile(dir) {
  const path = join(dir, "child-settings.json");
  replaceFile(path, `${JSON.stringify(NO_ISOLATION_SETTINGS, null, 2)}\n`);
  return path;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Start the child of a unit. `options["permission-mode"]` is the permission
 * mode of the orchestrator session: the child gets it, or the narrower one
 * of the unit (`permission_mode`), never a wider one. Refused while the unit
 * has a live child.
 */
export function startChild(options, env = process.env) {
  const id = stringOption(options.unit);
  const { dir, state, graph, unit, entry } = loadUnit(options, id, "start");
  const orchestratorMode = stringOption(options["permission-mode"]);
  if (!orchestratorMode)
    throw new OrchestrateError(
      "child start needs --permission-mode <mode>: the permission mode of the orchestrator session",
      2
    );
  const permission = withCli(() =>
    childPermissionMode(orchestratorMode, unit.permission_mode ?? null)
  );
  if (!CHILD_KINDS.includes(unit.kind) || isWaitUnit(unit, entry))
    throw new OrchestrateError(
      CHILD_KINDS.includes(unit.kind)
        ? `Unit ${id} still waits for its pull request: start its wait with "wait start ${id}"`
        : `Unit ${id} is a ${unit.kind} unit: only ${CHILD_KINDS.join(", ")} units get a child`
    );
  if (state.phase !== "run")
    throw new OrchestrateError(
      `The run is in phase ${state.phase}: children start only in phase run`
    );
  if (LANDED.includes(entry?.status))
    throw new OrchestrateError(
      `Unit ${id} is ${entry.status}: nothing to start`
    );
  if (entry?.child && entry.child.launcher === LAUNCHER)
    endRecordedChild(entry, id, env);

  const config = configOf(state.config_snapshot);
  const repo = unit.repo_dir ?? state.project_dir ?? null;
  if (!repo)
    throw new OrchestrateError(
      `Unit ${id} has no checkout${unit.repo ? ` of ${unit.repo}` : ""}: resolve its repository first`
    );
  const base = stringOption(options.base) ?? defaultBranchOf(repo) ?? "main";
  const { model, effort } = modelOf(unit, config, options, entry);
  const path = worktreePathOf(config, dir, unit, repo);
  const branch = branchOf(unit, dir);
  freeBranch(state, branch, path, leftWorktrees(state, id));
  const worktree = ensureWorktree({ repo, path, branch, base });
  const setup = setupChildWorktree({
    worktree: worktree.path,
    repo,
    base,
    runDir: dir,
    env
  });

  const attempt = (entry?.attempts ?? 0) + 1;
  const resume = startedRun(unit, dir);
  const brief = writeChildBrief(unit, {
    runDir: dir,
    worktree: worktree.path,
    attempt,
    base,
    epic: graph.epic ?? null,
    ...indexFacts(unit, graph, state),
    released: releasedPackages(unit, graph, state),
    resume,
    pr: openPrOf(unit, entry, resume),
    autonomy: state.settings.autonomy ?? config.orchestrate?.autonomy
  });
  const name =
    stringOption(options.name) ??
    short(`${unit.id} ${unit.title ?? ""}`, NAME_MAX);
  const started = withCli(() =>
    startBackground(
      {
        model,
        effort,
        name,
        permissionMode: permission.mode,
        settings: settingsFile(dir),
        prompt: brief.prompt
      },
      { cwd: worktree.path, repoDir: repo, env }
    )
  );
  let sessionId = null;
  try {
    sessionId =
      findSession(listSessions(env), { id: started.id })?.sessionId ?? null;
  } catch {
    // The session ID is looked up again by child open.
  }

  const at = now(env).toISOString();
  const child = {
    launcher: LAUNCHER,
    id: started.id,
    session_id: sessionId,
    name,
    attempt,
    worktree: worktree.path,
    branch: worktree.branch,
    base,
    model,
    effort,
    permission_mode: permission.mode,
    brief: brief.path,
    started_at: at,
    stopped_at: null
  };
  updateState(
    dir,
    (s) => {
      const e = s.units[id];
      e.status = "running";
      e.run_dir = unit.run_dir ?? unitRunDir(dir, id);
      e.started_at = at;
      e.ended_at = null;
      e.reason = null;
      e.attempts = attempt;
      e.child = child;
    },
    env
  );
  return {
    unit: id,
    status: "running",
    child,
    open: childCommands(id, child),
    worktree: { ...worktree, setup },
    narrowed: permission.narrowed
      ? `The unit asked for ${unit.permission_mode}, wider than the orchestrator's ${orchestratorMode}: the child got ${permission.mode}`
      : null
  };
}

/** What the child of a unit is doing: working, needs-permission, idle or gone. */
export function childState(options, env = process.env) {
  const id = stringOption(options.unit);
  const { entry } = loadUnit(options, id, "state");
  const child = recordedChild(entry, id);
  const { session, state } = withCli(() => sessionOf(child, env));
  return {
    unit: id,
    state,
    child: child.id,
    session_id: session?.sessionId ?? child.session_id ?? null,
    attempt: child.attempt,
    cli: session
      ? { state: session.state ?? null, status: session.status ?? null }
      : null
  };
}

/** Stop the child of a unit; its conversation and worktree are kept. */
export function stopChild(options, env = process.env) {
  const id = stringOption(options.unit);
  const { dir, entry } = loadUnit(options, id, "stop");
  const child = recordedChild(entry, id);
  const result = withCli(() => stopSession(child.id, env));
  const at = now(env).toISOString();
  updateState(
    dir,
    (s) => {
      if (s.units[id]?.child?.id === child.id)
        s.units[id].child.stopped_at = at;
    },
    env
  );
  return { unit: id, child: child.id, ...result };
}

/** The command that opens the session of a unit's child in Desktop. */
export function openChild(options, env = process.env) {
  const id = stringOption(options.unit);
  const { entry } = loadUnit(options, id, "open");
  const child = recordedChild(entry, id);
  let sessionId = child.session_id;
  if (!sessionId)
    sessionId = withCli(() => sessionOf(child, env)).session?.sessionId ?? null;
  if (!sessionId)
    throw new OrchestrateError(
      `No session ID for the child ${child.id} of unit ${id}: claude agents does not list it`
    );
  return {
    unit: id,
    session_id: sessionId,
    worktree: slash(child.worktree),
    command: openCommand(sessionId),
    commands: childCommands(id, { ...child, session_id: sessionId })
  };
}

/** `child <start|state|stop|open> <unit>`: the background launcher commands. */
export function cmdChild(args, options, env = process.env) {
  const [sub, id] = args;
  if (!CHILD_COMMANDS.includes(sub))
    throw new OrchestrateError(
      `child needs a command: ${CHILD_COMMANDS.join(", ")}`,
      2
    );
  const opts = { ...options, unit: id ?? options.unit };
  switch (sub) {
    case "start":
      return startChild(opts, env);
    case "state":
      return childState(opts, env);
    case "stop":
      return stopChild(opts, env);
    default:
      return openChild(opts, env);
  }
}
