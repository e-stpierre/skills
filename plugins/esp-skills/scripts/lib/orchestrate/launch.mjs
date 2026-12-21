// esp-orchestrate launcher: picks how a unit's child runs, and is the one
// entry of the `child` commands. The rest of the orchestrator never knows how
// a child was launched.
//
// `orchestrate.launcher` (or --launcher) chooses: `auto` uses the pool of
// Desktop workers (launch-desktop.mjs) when the session has the Desktop
// session tools (--session-tools), else background children
// (launch-background.mjs); `desktop` and `background` force one. With no free
// worker, or after a refused call, the unit gets a background child, and the
// reason is logged as a decision.

import { appendDecision } from "../../runs.mjs";
import { configOf, runDirOf, stringOption } from "../ship/state.mjs";
import {
  CHILD_OPTIONS as BACKGROUND_OPTIONS,
  childState,
  LAUNCHER as BACKGROUND,
  openChild,
  sessionOf,
  startChild,
  stopChild,
  withCli
} from "./launch-background.mjs";
import {
  archiveWorkers,
  assignWorker,
  clearedWorker,
  desktopOpen,
  desktopState,
  desktopStop,
  LAUNCHER as DESKTOP,
  listWorkers,
  recordWorker,
  refusedCall,
  releaseWorker
} from "./launch-desktop.mjs";
import { LAUNCHERS, OrchestrateError, readState } from "./state.mjs";

export { LAUNCHERS };
export const CHILD_COMMANDS = [
  "start",
  "started",
  "state",
  "stop",
  "open",
  "workers",
  "release",
  "cleared",
  "refused",
  "archive"
];
/** The options the child commands read, for the parser of orchestrate.mjs. */
export const CHILD_OPTIONS = [
  ...BACKGROUND_OPTIONS,
  "call",
  "count",
  "launcher",
  "orchestrator-model",
  "reason",
  "session-id",
  "session-tools",
  "worktree"
];
/** The child options that take no value. */
export const CHILD_FLAGS = ["session-tools"];

/**
 * The launcher of a start: `{ launcher, why }`. --launcher, else the launcher
 * of the run (init --launcher), else orchestrate.launcher, else auto; auto is
 * desktop with --session-tools.
 */
export function launcherOf(config, options, runLauncher = null) {
  const forced = stringOption(options.launcher);
  const setting =
    forced ?? runLauncher ?? config.orchestrate?.launcher ?? "auto";
  if (!LAUNCHERS.includes(setting))
    throw new OrchestrateError(
      `--launcher must be one of ${LAUNCHERS.join(", ")}`,
      2
    );
  if (setting !== "auto")
    return {
      launcher: setting,
      why: forced
        ? "--launcher"
        : runLauncher
          ? "the launcher of the run"
          : "orchestrate.launcher"
    };
  return options["session-tools"] === true
    ? { launcher: DESKTOP, why: "auto, with the session tools" }
    : { launcher: "background", why: "auto, without the session tools" };
}

/** Start a background child for a unit the pool could not take; logs why. */
function fallBack(options, reason, env) {
  const dir = runDirOf(options);
  const id = stringOption(options.unit);
  const out = startChild(options, env);
  appendDecision(
    dir,
    {
      phase: "run",
      source: "policy",
      risk: "low",
      decision: `Unit ${id}: background child instead of a Desktop worker`,
      rationale: reason,
      refs: [id]
    },
    env
  );
  return { ...out, launcher: "background", fallback: reason };
}

/** `child start <unit>`: on the launcher of the run, else in the background. */
export function start(options, env = process.env) {
  if (!stringOption(options["permission-mode"]))
    throw new OrchestrateError(
      "child start needs --permission-mode <mode>: the permission mode of the orchestrator session",
      2
    );
  const state = readState(runDirOf(options));
  const entry = state.units[stringOption(options.unit)];
  if (entry?.status === "running" && entry.child?.launcher === DESKTOP)
    throw new OrchestrateError(
      `Unit ${options.unit} already has a live child (worker ${entry.child.worker}): wait for its report, or record it first`
    );
  const choice = launcherOf(
    configOf(state.config_snapshot),
    options,
    state.settings.launcher ?? null
  );
  if (choice.launcher === "background")
    return {
      ...startChild(options, env),
      launcher: "background",
      why: choice.why
    };
  // startChild refuses a live background child; the pool must refuse it too,
  // or the unit runs twice.
  if (entry?.child?.launcher === BACKGROUND) {
    const live = withCli(() => sessionOf(entry.child, env));
    if (live.state !== "gone")
      throw new OrchestrateError(
        `Unit ${options.unit} already has a live child (${entry.child.id}, ${live.state}): stop it first with "child stop ${options.unit}", or wait for its report`
      );
  }
  const out = assignWorker(options, env);
  if (!out.fallback) return { ...out, why: choice.why };
  return {
    ...fallBack(options, out.fallback, env),
    why: choice.why,
    lost: out.lost
  };
}

/**
 * `child refused <unit> --call <call> --reason <text>`: a refused clear keeps
 * the worker out of the pool; a refused model or message gives the unit a
 * background child.
 */
function refused(options, env) {
  const out = refusedCall(options, env);
  if (!out.unit_freed) return out;
  if (!stringOption(options["permission-mode"]))
    throw new OrchestrateError(
      `Worker ${out.worker} is out of the pool. Start unit ${out.unit} again with child start ${out.unit} --permission-mode <mode>`,
      2
    );
  return {
    ...fallBack(
      options,
      `Worker ${out.worker} refused the ${out.call} call: ${out.reason}`,
      env
    ),
    refused: out
  };
}

/** The launcher that started the recorded child of a unit. */
function launcherOfUnit(options) {
  const id = stringOption(options.unit);
  if (!id) return null;
  const state = readState(runDirOf(options));
  return state.units[id]?.child?.launcher ?? null;
}

/** `child <command> [<unit> | <worker>]`: every launcher command. */
export function cmdChild(args, options, env = process.env) {
  const [sub, id] = args;
  if (!CHILD_COMMANDS.includes(sub))
    throw new OrchestrateError(
      `child needs a command: ${CHILD_COMMANDS.join(", ")}`,
      2
    );
  if (sub === "started")
    return recordWorker({ ...options, worker: id ?? options.worker }, env);
  if (sub === "workers") return listWorkers(options);
  if (sub === "archive") return archiveWorkers(options, env);
  const opts = { ...options, unit: id ?? options.unit };
  const desktop = () => launcherOfUnit(opts) === DESKTOP;
  switch (sub) {
    case "start":
      return start(opts, env);
    case "release":
      return releaseWorker(opts, env);
    case "cleared":
      return clearedWorker(opts, env);
    case "refused":
      return refused(opts, env);
    case "state":
      return desktop() ? desktopState(opts, env) : childState(opts, env);
    case "stop":
      return desktop() ? desktopStop(opts, env) : stopChild(opts, env);
    default:
      return desktop() ? desktopOpen(opts) : openChild(opts, env);
  }
}
