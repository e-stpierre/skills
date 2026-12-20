#!/usr/bin/env node
// esp-skills state and dispatch for esp-orchestrate.
//
// esp-orchestrate takes one request that spans several pull requests,
// possibly across several repositories, to merged code. It runs a task graph
// of units: `build` and `adopt` units ship through esp-ship, `await-pr` waits
// for a pull request to appear then adopts it, and `check` polls a command
// until it succeeds. This script keeps everything deterministic out of the
// model: the orchestrator state, the graph and its validation, the
// repositories of the units, what to run next, and the outcome of the run.
// State lives in <run-dir>/orchestrate.json and the graph in
// <run-dir>/graph.json; this script is the only writer of both, so an
// interrupted run rebuilds what to do from disk.
//
// The logic lives in lib/orchestrate/: state (orchestrate.json, graph.json,
// init, show), graph (validation, order, repositories, intake), epic (the
// graph of an epic index and the state of its milestones), schedule (which
// units may run together, and the workers they need), next (the single next
// action, its payload and the outcome), units (the unit, wait, approval,
// housekeeping and resume transitions), queue (what the units raise outside
// their own work, in queue.jsonl and ask-orchestrator.md), decide (the
// autonomy level, and where an answer of the owner goes), recover (what a
// child that ended means for its unit, and the next step), limits (usage
// limits and the critical stops only the owner can lift) and resume (a new
// session continues the run, and the locks of the run and of its epic).
//
// Every command prints JSON to stdout. Exit codes: 0 ok, 1 failure or invalid
// state, 2 usage.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireKnownOption } from "./lib/cli-options.mjs";
import { cmdBrief, cmdOutcome } from "./lib/orchestrate/brief.mjs";
import { cmdAnswer, cmdDecide } from "./lib/orchestrate/decide.mjs";
import { cmdIntakeEpic } from "./lib/orchestrate/epic.mjs";
import { cmdEvents } from "./lib/orchestrate/events.mjs";
import { cmdIntake } from "./lib/orchestrate/graph.mjs";
import {
  CHILD_FLAGS,
  CHILD_OPTIONS,
  cmdChild
} from "./lib/orchestrate/launch.mjs";
import { cmdCritical, cmdLimit } from "./lib/orchestrate/limits.mjs";
import { cmdNext } from "./lib/orchestrate/next.mjs";
import { cmdQueue } from "./lib/orchestrate/queue.mjs";
import {
  cmdRecord,
  cmdUnitGraph,
  GRAPH_COMMANDS
} from "./lib/orchestrate/recover.mjs";
import { cmdReport } from "./lib/orchestrate/report.mjs";
import { cmdLock, cmdResume } from "./lib/orchestrate/resume.mjs";
import { cmdPool, cmdSchedule } from "./lib/orchestrate/schedule.mjs";
import {
  cmdInit,
  cmdShow,
  OrchestrateError
} from "./lib/orchestrate/state.mjs";
import {
  cmdApprove,
  cmdHousekeep,
  cmdUnit,
  cmdWait
} from "./lib/orchestrate/units.mjs";
import { cmdWaitEvents } from "./lib/orchestrate/wait.mjs";

export { OrchestrateError };

const USAGE = `Usage: node orchestrate.mjs <command> [args] --run-dir <path> [options]

Commands:
  init                 Create orchestrate.json (--request <text> --project-dir <path>) and freeze
                       the config to config.snapshot.json, the snapshot every unit's esp-ship
                       --parent-run starts from. Settings come from the options, else the
                       orchestrate config section; --autonomy, --launcher and --only hold
                       for this run only, and brief prints them. A second call prints the state
  show                 Print orchestrate.json with the recorded graph (null before intake)
  intake               Validate a task graph (--graph <file>): unique IDs, kinds, depends_on
                       targets, cycles, owner/name repositories, the fields of each kind and
                       the setting enums; fill the unit defaults from the run and resolve each
                       repository (orchestrate.repos, else the project or a sibling directory
                       whose origin matches): { units, order, unresolved, decisions }. --record
                       writes graph.json, sets every unit pending, moves the run to approve (run
                       with -i off) and logs one decision per sizing choice and per non-auto
                       merge policy. An invalid graph exits 1 with every error and writes nothing.
                       With --epic <index> instead, build the graph from the milestones checklist
                       of an epic, with no model: one ship unit per row with a plan, one gate per
                       row without, the dependencies of (needs ...), the branch and files of each
                       plan, the mode and exclusive resources of ## Parallel Work, and the state of
                       each unit from GitHub and its run directory (<runs.root>/<epic>-<NN>):
                       merged, open-pr, resumable or not-started, and opened or closed for a gate.
                       Prints { mode, units, order, next, warnings }. Needs no run directory, and
                       writes only with --record. An unreadable row exits 1 with its line
  approve              Record the approval of the graph and the master plan: phase run
  schedule             What may start now and why the rest waits, for the units an orchestrator
                       session runs. Reads only: { start, running, held, waiting, gates,
                       stopped }, in checklist order, with the ready fix and investigate units
                       first. A held unit has every dependency landed and a reason: decision
                       (an ask-and-wait item of the queue blocks it), files (a shared file, or
                       a missing **Files** list), resource, sequential, limit (max_parallel
                       children) or usage-limit. A waiting unit names what it needs. gates:
                       closed, waiting for the owner. outside: the units --only leaves out
  pool                The workers a graph needs: min(max_parallel, peak) + pool_spare, where
                       the peak is the most ship units that may run together. Prints the units
                       behind the peak, why it is below max_parallel (reason), the units a
                       missing **Files** list keeps from overlapping (missing_files) and the
                       independent pairs that share a file or a resource (apart). Reads the
                       graph of --run-dir, or of --epic <index> before any run. Writes nothing
  next                 What to run now, exactly one action, read from the files only:
                       intake (no graph), checkpoint (approve-plan with -i plan or all,
                       before-unit with -i all, unresolved-repo), housekeep (a merged unit
                       not housekept: the housekeep.mjs run arguments, with --rebase for the
                       branches of later unstarted build units of the checkout), spawn-unit or
                       run-unit-inline (a unit to resume, then a ready build, adopt, or
                       await-pr that found its pull request: the esp-ship skill
                       arguments), start-wait (a wait to restart, then a ready check or
                       await-pr: the wait-for.mjs arguments), idle (units or waits running)
                       or finish (every unit terminal). A unit is ready when its dependencies
                       are merged or done; at most max_parallel units or waits run at once,
                       never two units of one checkout. Unit mode auto runs inline with -i
                       all, with CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH below 3, or for the
                       last unit left, else as a subagent
  unit <cmd> <id>      Unit transitions: start [--mode subagent|inline] (pending and ready,
                       or resumable, -> running), done --status merged|done [--pr <url>]
                       [--merge-commit <sha>] (running -> merged or done; refused in a graph of
                       session units, which record lands), failed --reason
                       <text> [--status failed|halted] and blocked --reason <text>
                       [--question <text>] (-> awaiting-human). A stopped unit blocks its
                       dependents. For the units of an orchestrator session: add --kind
                       fix|investigate --brief <text> [--title <text>] [--blocks <id>]
                       [--files <path>] [--branch <name>] [--repo <owner/name>] puts a unit in
                       the running graph (the blocked units wait for it, and the stopped ones go
                       again after it; a fix gets their files by default), and retry [--by owner]
                       sends a stopped unit again once its cause is gone
  record               What the child of a running unit came to (--unit <id>), from its report
                       (reports/<id>.json) and the ship.json of its run. A merged unit is checked
                       with gh pr view, and refused while its pull request is open. Otherwise
                       names the case and its first response: { case, status, response,
                       recoveries, dependents }, with response.action resume, fix, investigate,
                       decide, ask-owner, wait or critical-stop. --case names what the files do
                       not show, or corrects it. Past orchestrate.max_recoveries the case is
                       repeated-failure, and the unit waits for the owner, or is stuck when the
                       autonomy level asks nobody
  report               What a child ends with (--unit <id> --attempt <n> --status <status>
                       --summary <text> [--pr <url>], or --result <path of result.md> for an
                       investigation): writes reports/<id>.json. A report of an older attempt than
                       the brief of the unit is refused. With no --status, the ship.json of an ended
                       esp-ship run is the report of a ship unit
  wait <cmd> <id>      Wait of a check or await-pr unit: start (pending and ready -> waiting,
                       prints the wait-for.mjs arguments) or record --result <json|file>
                       (the wait-for.mjs output: a check ends done, an await-pr keeps the
                       found pull request and is ready to adopt, awaiting-human and failed
                       stop the unit)
  wait                 With no command: sleep until something happens, then print the events
                       (saved in events.jsonl first). Exits on a child report, a new queue item,
                       a child gone or quiet (orchestrate.quiet_minutes), a permission prompt, an
                       ended check or await-pr wait, a merged or closed pull request of a unit
                       that waits on GitHub, a child stopped by a usage limit (from its
                       transcript, with the reset time), a usage limit that reset, and a critical
                       stop whose check passed. Local files every 5 seconds, sessions every 30,
                       GitHub and critical checks every 60; events less than 10 seconds
                       apart come out together, unhandled events at once. A new wait replaces
                       the previous one. With no event before --timeout-minutes, one heartbeat
                       line
  events <cmd> [<id>]  The events of the run: list (the unhandled ones) or done <id>... (handled:
                       a later wait no longer returns them)
  housekeep           Record the housekeep.mjs result of a merged unit (--unit <id>
                       --result <json|file>): the unit is housekept, the dirty checkout and
                       the rebased branches are recorded
  queue <cmd> [<id>]   What the units raise outside their own work, in queue.jsonl, with
                       ask-orchestrator.md regenerated on each change: add (--unit <id> --kind
                       <kind> --title <text>: a new AO-<n>, or an update when the unit raised the
                       same title before; a resolved one opens again), list [--status <status>]
                       [--unit <id>] (waiting for the owner, then open, deferred and resolved),
                       resolve <id> --by <who> --option <letter> and/or --answer <text>, and
                       defer <id> --reason <text> [--by <who>]
  decide               What to do with the choice of a queue item (--item <id> --importance
                       <kind> [--default <letter>]), from orchestrate.autonomy and ask_on: apply
                       (the item is resolved with the default), ask-and-apply (the default is
                       applied and the item waits for the owner) or ask-and-wait (nothing is
                       applied before the answer). An item of a gate unit is an owner-gate.
                       Logs a decision
  answer               Record the owner's answer (--item <id> --option <letter> and/or --answer
                       <text>) and where to apply it: { where, units }, with note (a unit that is
                       not running), message (running) or correction (already landed) for each
                       unit the item touches, and none when the work already follows it. where
                       is the one that needs the most work. Logs a decision
  brief                The whole run in a short text (under 6,000 characters), for a session
                       with no memory: settings, progress (finished units counted, not
                       listed), running children, held and stopped units with their reasons,
                       events not handled, questions waiting for the owner, open queue
                       items, and the next allowed actions from the scheduler, the
                       queue and the recoveries. Each list is cut at a limit and says
                       how many were left out
  resume               Make running units resumable (--resume, same unit run directory),
                       restart the started waits with their state file, and send the units
                       awaiting a human again; their blocked dependents become pending. For a
                       graph of session units (--session-id <id>): take the locks (lock take),
                       then compare the state with the live sessions, the run directories and
                       GitHub. A child alive is kept; a gone one with a report is left to
                       record; a merged pull request lands its unit; any other unit is pending
                       again for child start, whose child runs esp-ship --resume (its run
                       exists), --pr (only its open pull request does) or starts anew, with no
                       recovery counted. Units awaiting a human go again (resumed), except
                       those an open critical stop holds. Workers whose session is gone are
                       lost; waits restart; the usage limit and critical stops stay. Prints
                       { kept, restart, merged, record, unknown, resumed, restarted_waits,
                       lost_workers, locks }
  lock <cmd>           One orchestrator per run and per epic: take --session-id <id> takes the
                       run lock (orchestrator-lock.json) and, for an epic, the epic lock
                       (<runs.root>/.locks/epic-<slug>.json), each naming the session. A lock
                       of another live session is refused, one whose session is gone is taken
                       over. show; release --session-id <id>
  outcome              For a graph of session units: what landed, what did not and why, the
                       decisions by risk, and the deferred and open items. Else the outcome of
                       the run: merged, partial, awaiting-human, halted or failed
                       (running until every unit is terminal), one entry per unit, the dirty
                       checkouts, and the command that resumes the run
  child <cmd> [<id>]   The child of a unit, on the launcher of the run (orchestrate.launcher or
                       --launcher: auto takes the Desktop worker pool with --session-tools, else
                       background children). start <unit> --permission-mode <mode> [--model]
                       [--effort] [--name] [--base]: a background child in the unit's worktree,
                       or the calls that give the unit to a worker (set its model, never above
                       --orchestrator-model, then send the brief); with no free worker the unit
                       gets a background child and the reason is logged. state, stop, open
                       <unit>: working, needs-permission, idle or gone; stop the child; the
                       command that opens it in Desktop. Pool: workers [--count <n>] (the pool
                       and the calls that open the missing workers), started <W<n>>
                       --session-id <id> --worktree <path> (an opened worker is free), release
                       <unit> (the clear of the worker of a unit recorded as finished), cleared
                       <unit>, refused <unit> --call model|message|clear --reason <text> (a
                       refused clear keeps the worker out of the pool; a refused model or
                       message gives the unit a background child) and archive (the workers with
                       nothing uncommitted, at the end of the run)
  critical <cmd> [<id>]  What only the owner can fix (billing, an expired login, a missing secret):
                       add --units <id> --action <text> [--cause billing|login|secret|other]
                       [--needs none|ci|github|all] [--check <command>] [--cwd <dir>] records a
                       stop CS-<n> and prints the push. Besides its units, it holds the units that
                       need what is missing: ci (billing: units whose pull request runs checks),
                       github (login: units that push), all or none (default from the cause).
                       wait runs the check every minute until it passes. list; clear <id> [--by
                       <who>] lifts it and sends its units again, with no recovery counted
  limit clear          Lift the usage limit, as after a message of the owner when the limit gave
                       no reset time. Prints the units that resume

Options:
  --run-dir <path>          Run directory (required, except by intake --epic without --record
                            and pool --epic)
  --project-dir <path>      init: the repository the request starts from (default: the git root);
                            sibling directories are searched for the unit repositories
  --request <text>          init: the request
  --interactive <mode>      init: off, plan or all (default: defaults.interactive)
  --unit-mode <mode>        init: auto, subagent or inline (default: orchestrate.unit_mode)
  --max-parallel <n>        init: units or waits running at once, 1 to 4
                            (default: orchestrate.max_parallel)
  --merge-policy <policy>   init: default merge policy of the units: auto, human or none
                            (default: ship.merge_policy)
  --max-rounds <n>          init: default pull request fix rounds of the units
                            (default: fix-review.max_rounds)
  --no-housekeeping         init: skip the git housekeeping after each merge
  --no-write-back           init: skip the write-back unit
  --autonomy <level>        init: ask-all, ask-important or full-auto, for this run
                            (default: orchestrate.autonomy)
  --only <ids>              init: the units of this run, as IDs and ranges in checklist order,
                            comma-separated (03-05,07). The others never start, and the run
                            ends when these are terminal. Fix and investigate units are kept
  --graph <file>            intake: the task graph (JSON)
  --epic <index>            The index of an epic (markdown), in place of --graph (intake) or of
                            --run-dir (pool);
                            --project-dir names its checkout (default: the repository of the index)
  --record                  intake: write graph.json and the decisions
  --mode <mode>             unit start: subagent or inline (default: the mode next resolved)
  --status <status>         unit done: merged or done; unit failed: failed or halted; queue list:
                            waiting, open, deferred or resolved
  --pr <url>                unit done: the pull request of the unit
  --merge-commit <sha>      unit done: the merge commit
  --reason <text>           unit failed, unit blocked: why the unit stopped; queue defer: why
                            the item can wait
  --question <text>         unit blocked: what the human has to answer
  --result <json|file>      report: the path of result.md; wait record, housekeep: the JSON output of wait-for.mjs or
                            housekeep.mjs, inline or as a file (its last JSON line)
  --attempt <n>             report: the attempt number printed in the brief of the child
  --summary <text>          report: what the child did, in one line
  --unit <id>               housekeep: the merged unit; queue add: the unit that raises the item,
                            or orchestrator; queue list: only its items; record: the unit
  --case <case>             record: paused, time-budget, conflict, verification, ci (fails on
                            something the branch did not touch), decision, died, quiet,
                            permission, usage-limit, critical (billing, an expired login, a missing
                            secret) or failure
  --timeout-minutes <n>     wait: minutes before the heartbeat (default 110, at most 119)
  --until <time>            record: when the usage limit resets. Recording the same unit again
                            replaces it
  --kind <kind>             queue add: question, bug, conflict, failure, risk, research or idea;
                            unit add: fix or investigate
  --brief <text>            unit add: what the unit has to do or find out
  --files <path>            unit add: a file it may change (repeatable, or comma-separated)
  --branch <name>           unit add: the existing branch it works on
  --repo <owner/name>       unit add: its repository (default: the one of the units it blocks)
  --title <text>            queue add: the problem in one line; the same title is the same problem;
                            unit add: the title of the unit
  --detail <text>           queue add: what the title leaves out, in a few sentences
  --blocks <id>             queue add, unit add: a unit that cannot continue without it
                            (repeatable, or comma-separated). schedule holds the units of an
                            item whose decision waits for the owner (ask-and-wait)
  --evidence <path|url>     queue add: a file or a link that shows it (repeatable)
  --choice <text>           queue add: an option to decide between (repeatable): a, b, c in order
  --recommended <letter>    queue add: the recommended choice (required with --choice)
  --default <letter>        queue add: the choice already applied while nobody answered; decide:
                            the choice to apply (default: the recommended one)
  --item <id>               decide, answer: the queue item (AO-<n>)
  --importance <kind>       decide: routine; scope, product, irreversible or repeated-failure; or a
                            case never decided on a default: owner-gate, critical-security,
                            force-push (outside a task branch), branch-rule (a bypass) or
                            owner-only (only the owner can do it)
  --option <letter>         queue resolve, answer: the choice taken
  --answer <text>           queue resolve, answer: the answer in words
  --by <who>                queue resolve, queue defer: owner, orchestrator or a unit ID
                            (queue defer default: orchestrator); unit retry: owner, required for
                            a unit that used up its recoveries
  --launcher <launcher>     init: the launcher of the run; child start: auto, desktop or
                            background (default: the run's, else orchestrate.launcher)
  --session-tools           child start: the session has the Desktop session tools (auto -> desktop)
  --permission-mode <mode>  child start, refused: the permission mode of the orchestrator session
  --orchestrator-model <m>  child start, workers: the model of the orchestrator, the
                            highest a worker gets (default: the ship model, else opus)
  --model, --effort <v>     child start: the model and effort of the child (default: the unit's);
                            child started: the model of the worker
  --name <text>             child start: the name of a background child
  --base <branch>           child start: the base branch (default: the repository's)
  --session-id <id>         child started: the session of the opened worker; resume, lock: the
                            session of this orchestrator
  --worktree <path>         child started: the worktree the app made for the worker
  --call <call>             child refused: model, message or clear
  --count <n>               child workers: the pool size (default: what the plan needs)
  --units <id>              critical add: a unit the stop names (repeatable, or comma-separated)
  --action <text>           critical add: what the owner must do
  --cause <cause>           critical add: billing, login, secret or other (default)
  --needs <needs>           critical add: none, ci, github or all (default: from the cause)
  --check <command>         critical add: a command that passes once the stop is fixed
  --cwd <dir>               critical add: where the check runs (default: the project directory)
  --help                    Show this help

Environment:
  ESP_GH_CMD                JSON array replacing the gh command (tests)
  ESP_TIME_ZONE             The time zone of a limit message that names none (default: this machine)`;

const BOOLEAN_FLAGS = new Set([
  "record",
  "resume",
  "no-housekeeping",
  "no-write-back",
  "help",
  ...CHILD_FLAGS
]);

/** Options that may be repeated: their value is always a list. */
const LIST_FLAGS = new Set(["blocks", "choice", "evidence", "files", "units"]);

/** Every option a command or a module of lib/orchestrate/ reads. */
const KNOWN_OPTIONS = new Set([
  ...BOOLEAN_FLAGS,
  ...LIST_FLAGS,
  ...CHILD_OPTIONS,
  "action",
  "answer",
  "attempt",
  "autonomy",
  "branch",
  "brief",
  "by",
  "case",
  "cause",
  "check",
  "cwd",
  "default",
  "detail",
  "epic",
  "graph",
  "importance",
  "interactive",
  "item",
  "kind",
  "max-parallel",
  "max-rounds",
  "merge-commit",
  "merge-policy",
  "mode",
  "needs",
  "only",
  "option",
  "pr",
  "project-dir",
  "question",
  "reason",
  "recommended",
  "repo",
  "request",
  "result",
  "run-dir",
  "status",
  "summary",
  "timeout-minutes",
  "title",
  "unit",
  "unit-mode",
  "until"
]);

export function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h") options.help = true;
    else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      requireKnownOption(key, KNOWN_OPTIONS, OrchestrateError);
      if (BOOLEAN_FLAGS.has(key))
        options[key] = eq === -1 ? true : arg.slice(eq + 1) !== "false";
      else {
        const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
        if (value === undefined)
          throw new OrchestrateError(`--${key} requires a value`, 2);
        if (LIST_FLAGS.has(key)) (options[key] ??= []).push(value);
        else options[key] = value;
      }
    } else positional.push(arg);
  }
  return { command: positional[0], args: positional.slice(1), options };
}

export function run(argv, env = process.env) {
  const { command, args, options } = parseArgs(argv);
  if (options.help || !command)
    return { output: USAGE, exitCode: options.help ? 0 : 2 };
  switch (command) {
    case "init":
      return { output: cmdInit(options, env) };
    case "show":
      return { output: cmdShow(options) };
    case "intake":
      return {
        output:
          options.epic === undefined
            ? cmdIntake(options, env)
            : cmdIntakeEpic(options, env)
      };
    case "approve":
      return { output: cmdApprove(options, env) };
    case "schedule":
      return { output: cmdSchedule(options, env) };
    case "pool":
      return { output: cmdPool(options, env) };
    case "next":
      return { output: cmdNext(options, env) };
    case "unit":
      return {
        output: GRAPH_COMMANDS.includes(args[0])
          ? cmdUnitGraph(args, options, env)
          : cmdUnit(args, options, env)
      };
    case "record":
      return { output: cmdRecord(options, env) };
    case "report":
      return { output: cmdReport(options) };
    case "wait":
      // Bare `wait` sleeps until an event; its output is a promise.
      return {
        output:
          args.length === 0
            ? cmdWaitEvents(options, env)
            : cmdWait(args, options, env)
      };
    case "events":
      return { output: cmdEvents(args, options, env) };
    case "housekeep":
      return { output: cmdHousekeep(options, env) };
    case "queue":
      return { output: cmdQueue(args, options, env) };
    case "decide":
      return { output: cmdDecide(options, env) };
    case "answer":
      return { output: cmdAnswer(options, env) };
    case "brief":
      return { output: cmdBrief(options, env) };
    case "resume":
      return { output: cmdResume(options, env) };
    case "lock":
      return { output: cmdLock(args, options, env) };
    case "outcome":
      return { output: cmdOutcome(options, env) };
    case "child":
      return { output: cmdChild(args, options, env) };
    case "critical":
      return { output: cmdCritical(args, options, env) };
    case "limit":
      return { output: cmdLimit(args, options, env) };
    default:
      throw new OrchestrateError(`Unknown command: ${command}\n\n${USAGE}`, 2);
  }
}

const KNOWN_ERRORS = new Set([
  "OrchestrateError",
  "ShipError",
  "ConfigError",
  "RunsError",
  "LockTimeoutError"
]);

async function main() {
  try {
    const result = run(process.argv.slice(2));
    const output = await result.output;
    const exitCode = result.exitCode ?? 0;
    const text =
      typeof output === "string" ? output : JSON.stringify(output, null, 2);
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    process.exitCode = exitCode;
  } catch (err) {
    const known = KNOWN_ERRORS.has(err.name);
    process.stderr.write(
      `orchestrate error: ${known ? err.message : (err.stack ?? err)}\n`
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
