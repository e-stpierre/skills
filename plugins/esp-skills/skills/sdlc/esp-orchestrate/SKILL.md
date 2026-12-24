---
name: esp-orchestrate
description: Run an epic or a large request to merged pull requests by starting and steering child sessions that merge them. Use only on a clear request to orchestrate an epic or a multi-pull-request change, or to resume such a run.
argument-hint: "[-u|--resume] [-c|--check] [-d|--run-dir <path>] [-a|--autonomy <level>] [-l|--max-parallel <n>] [-L|--launcher <launcher>] [-O|--only <range>] [request]"
compatibility: "Claude Code only (child sessions, the Desktop session tools and PushNotification): stops in Codex. Requires the claude CLI, git, gh signed in and Node 22"
---

# ESP Orchestrate

## Overview

Take one request to merged code from a session the owner starts on Claude Desktop or the phone. The request is an epic, a prompt, a document, a task list or an open pull request. This session never does the work: it starts one child session per unit (a milestone shipped by `esp-ship`, a fix, an investigation, the planning of an epic), ends its turn, and wakes when a script sees something happen. It answers each failure, question and discovered bug with a decision, asks the owner only what the autonomy level sends to them, and reports what landed. `scripts/orchestrate.mjs` keeps every piece of state in the run directory, so a compaction or a restart loses nothing.

`preflight -> intake -> pool -> open workers -> start ready units -> wait -> (event wakes the session) -> brief -> record, decide, start -> wait -> ... -> outcome -> summary`

## Arguments

### Definitions

- **`[-u|--resume]`** (optional): Continue a run from its files: the run in `--run-dir`, else the latest esp-orchestrate run still `running`. A unit whose child is still alive keeps it; the others start again where their files say they stopped.
- **`[-c|--check]`** (optional): Only look whether the orchestrator of each running run still works, and alert the owner about one that stalled (see Stall Check). It starts, resumes and records nothing. Made for a scheduled task. No other option goes with it.
- **`[-d|--run-dir <path>]`** (optional): The run directory to create, or to resume. Without it, a new run is created under `runs.root`.
- **`[-a|--autonomy <level>]`** (optional): Who decides for this run: `ask-all` (every decision goes to the owner, and its unit waits), `ask-important` (the kinds in `orchestrate.ask_on` go to the owner, and the recommended default is applied meanwhile) or `full-auto` (nothing is asked; each decision is made and logged). Defaults to `orchestrate.autonomy` (`ask-important`).
- **`[-l|--max-parallel <n>]`** (optional): Children running at once, `1` to `4`. Defaults to `orchestrate.max_parallel` (`3`).
- **`[-L|--launcher <launcher>]`** (optional): How children run: `background` (background sessions), `desktop` (a pool of Desktop workers) or `auto` (`desktop` when this session has the Desktop session tools, else `background`). Defaults to `orchestrate.launcher` (`background`).
- **`[-O|--only <range>]`** (optional): The milestones of an epic this run takes, as IDs and ranges in checklist order, comma-separated (`03-05`, `M2-M4,M7`). The others never start, and the run ends when these are done. It applies to an epic: given with a request that is not one yet, it is kept for the epic the request leads to, and dropped with a warning when the request ends as one pull request.
- **`[request]`** (required unless resuming or checking): What to take to merged code: the path of an epic index, a document or task list, a prompt, a GitHub issue or pull request URL.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For turning the request into units (an epic, one pull request, a request that first needs an epic, open pull requests and other repositories), see [intake.md](references/intake.md): read it in step 4, before recording a graph that is not an epic
- For the recovery cases, the triage of found bugs, the difficulty that picks a model, and important versus routine decisions, see [recovery.md](references/recovery.md): read it before acting on the first `record` response other than `none`, and before the first `decide`
- For questions, pushes, the owner's messages and status on request, see [owner.md](references/owner.md): read it before the first question, push or owner message
- For the classes, the risk levels and the reply format (Replies), see [decision-policy.md](../../../references/decision-policy.md): read it before the first decision this session logs
- For `summary.md`, see [summary-template.md](../../../references/summary-template.md): read it in step 9
- For the run directory files and commands, see [run-directory.md](../../../references/run-directory.md): read it when a `runs.mjs` call fails

## Core Principles

- **This session decides, children work**: it runs the plugin scripts, the session tools, `PushNotification`, and reads briefs, reports and `result.md` files. It reads no source code or diff, runs no tests, edits no file, and never resolves a conflict itself: a child does
- **Files, not memory**: after a compaction or a resume, the first action is `orchestrate.mjs brief`. What a unit is doing, what waits for the owner and what to do next come from `brief` and the other script output, never from earlier turns. `orchestrate.mjs` is the only writer of the run state; `runs.mjs` writes `run.json`, `decisions.jsonl` and `notes.md`
- **Never hold the turn**: ask the owner in plain text, numbered (`Q3: a, b or c`), with a push. Never use the session's question tool: it holds the turn open until the answer, and the run stops handling events meanwhile. Every wait runs in the background
- **Continue on the default**: at `ask-important`, a question never holds work. The recommended default is applied at once, dependent work included, and a later answer is applied where the work stands
- **Never on a default, at any level**: an owner gate, an open critical security finding, a force-push outside a task branch, a bypassed branch rule, and anything only the owner can do (billing, a login, a secret)
- **No wider permissions**: a child gets this session's permission mode or a narrower one. A child blocked on a permission prompt is answered by the owner in that session, never relaunched with more. An approval the owner gives here does not reach a child: never relay one, and never run in this session, or in another, what a child was refused
- **Merged means checked**: a unit lands only through `orchestrate.mjs record`, which checks the merge on GitHub
- Run every script with a shell, with long option names. Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository
- Log each decision this session makes with `runs.mjs decision` when it is made; `decide` and `answer` log their own

## Skill-Specific Guidelines

### Commands

`orchestrate.mjs` is `node "../../../scripts/orchestrate.mjs"` and `runs.mjs` is `node "../../../scripts/runs.mjs"`. Every `orchestrate.mjs` command below takes `--run-dir <run-dir>` (only `intake --epic`, `pool --epic`, `lock --epic` and `health` work without a run). Each prints JSON, except `brief`; exit code 2 is a usage error, 1 a refused or failed step whose message says why.

Setup and state:

- `init --request <text> --project-dir <repo-root> [--max-parallel <n>] [--autonomy <level>] [--launcher <launcher>] [--only <range>]`: create the run state and freeze the configuration. The last three hold for this run only, and `brief` prints them
- `intake --epic <index> [--project-dir <checkout>] [--record]`: the graph of an epic, with the state of each milestone read from GitHub and its run directory. Without `--record` it writes nothing and needs no run
- `intake --graph <file> [--record]`: validate a graph written by this session (see intake.md); `--record` writes it
- `pool` (or `pool --epic <index> [--project-dir <checkout>]` before a run): the workers the plan needs, `min(max_parallel, peak) + pool_spare`, with `reason` when the peak is below `max_parallel`
- `merge-rule --permission-mode <mode>`: whether auto mode lets the children merge in each repository of the run: `status` `covered`, `missing`, `unknown` or `not-needed`, with the setting to `paste`. It writes nothing
- `lock take --session-id <id>`, `lock release --session-id <id>`: one orchestrator per run and per epic
- `lock --epic <index> [--project-dir <checkout>]`: whether an orchestrator holds the epic (exit 1 while one does), the check a ralph loop runs first
- `brief`: the whole run in a short text: settings, progress, running children, held and stopped units, events not handled, questions, open queue items, and `Next allowed actions`
- `schedule`, `show`: what may start and why the rest waits; the full state, when `brief` is not enough
- `resume --session-id <id>`: rebuild the run after a restart (step 2)
- `health [--stale-minutes <n>]`: whether the orchestrator of each running run still works (`ok`, `stalled`, `abandoned` or `unknown`), with the resume command of a stalled one
- `outcome`: what landed, what did not and why, the decisions by risk, the deferred and open items, the checkouts housekeeping left dirty (`dirty`) and the housekeeping that failed (`housekeeping_issues`)

Children and workers:

- `child workers [--count <n>] [--orchestrator-model <model>]`: the pool, and the `calls` that open the missing workers
- `child started <W<n>> --session-id <id> --worktree <path> --model <model>`: record an opened worker, with the model of its call
- `child start <unit> --permission-mode <mode> [--session-tools] [--orchestrator-model <model>] [--model <model>] [--effort <effort>] [--launcher <launcher>]`: start a background child, or give the unit to a free worker on its model (`calls`: send the brief). `open` gives the commands that show the child; `fallback` says why a unit got a background child
- `child refused <unit> --call message|clear --reason <text> [--permission-mode <mode>]`: a session tool refused a call
- `child release <unit>`, then `child cleared <unit>`: clear the worker of a unit recorded as finished, then record the clear
- `child state <unit>`, `child stop <unit>`, `child open <unit>`: `working`, `needs-permission`, `idle` or `gone`; stop the child; the commands that show it (`claude attach <id>`, `claude logs <id>`, and the one that opens it in Desktop)
- `child archive`: the calls that archive the workers with nothing uncommitted, at the end of the run

Events and recoveries:

- `wait [--timeout-minutes <n>]`: sleep with no model until something happens, then print the events. Always in the background
- `events list`, `events done <EV-n>...`: the events not handled yet; mark them handled
- `record --unit <id> [--case <case>] [--until <time>]`: what the child of a unit came to: `{ case, status, response, recoveries, last_attempt, dependents }`, with `response.action` one of `none`, `resume`, `fix`, `investigate`, `decide`, `ask-owner`, `wait` or `critical-stop`. A unit that merged is housekept in the same call (its checkout fast-forwarded, its merged branch deleted, unless `--no-housekeeping`), and `housekeeping` gives the result. It is `deferred` while the child still works in its worktree: a `report` event then asks for the same `record` again. A `notice` says that a newer plugin version is installed: pass it on to the owner in the message of this turn
- `unit add <id> --kind fix|investigate --brief <text> [--title <text>] [--blocks <id>] [--files <path>] [--branch <name>] [--repo <owner/name>]`: a fix or an investigation the blocked units wait for
- `unit retry <id> [--by owner]`: send a stopped unit again once its cause is gone
- `wait start <id>`, `wait record <id> --result <json|file>`: the wait of a `check` or `release` unit, or of an `await-pr` unit until its pull request appears
- `critical add --units <id> --action <text> [--cause billing|login|secret|other] [--needs none|ci|github|all] [--check <command>] [--cwd <dir>]`, `critical list`, `critical clear <id> [--by <who>]`: what only the owner can fix
- `limit clear`: lift a usage limit that gave no reset time, once the owner writes

Queue and decisions:

- `queue add --unit orchestrator --kind <kind> --title <text> [--detail <text>] [--blocks <id>] [--evidence <path|url>] [--choice <text>... --recommended <letter>] [--default <letter>]`: raise an item this session found
- `queue list [--status <status>] [--unit <id>]`, `queue resolve <id> --by <who> [--option <letter>] [--answer <text>]`, `queue defer <id> --reason <text> [--by <who>]`
- `decide --item <id> --importance <kind> [--default <letter>]`: `apply`, `ask-and-apply` or `ask-and-wait`, from the autonomy level of the run
- `answer --item <id> [--option <letter>] [--answer <text>]`: record the owner's answer, and where it goes (`note`, `message` or `correction`)

Run files: `runs.mjs create <slug> --title <text> --workflow esp-orchestrate --repo <owner/name> --project-dir <repo-root>` (or `--run-dir <path>` in place of the slug), `runs.mjs index --workflow esp-orchestrate --status running --limit 1`, `runs.mjs decision --run-dir <run-dir> --json <entry>`, `runs.mjs notes --append <text> --from operator --run-dir <run-dir>` (every child reads it in its brief; add `--milestone <unit>` for one unit, whose notes are never cut, or `--milestone orchestrator` for a note only this session needs), `runs.mjs update --status <status> --run-dir <run-dir>`, `runs.mjs check <run-dir>/summary.md`.

### Preflight

Check in this order. The first three stop the run with `Status: failed` and the fix; the others are a warning in the start message, and the run goes on:

1. **Claude Code, not Codex**: in Codex, or any harness without the `claude` CLI and child sessions, reply that esp-orchestrate runs only in Claude Code, and stop
2. **`gh` signed in**: `gh auth status` succeeds
3. **A trusted folder**: in `~/.claude.json`, the `projects` entry of `<repo-root>` has `hasTrustDialogAccepted: true`. Otherwise no child can start in its worktrees: the fix is to run `claude` once in `<repo-root>` and accept the trust prompt. After the intake, check the checkout of every other repository of the graph (`repo_dir`) the same way, before any unit starts
4. **The model**: this session runs on Opus. On another model, warn that children never get a model above this session's
5. **The auto-compact window**: `autoCompactWindow` in `~/.claude/settings.json` is at least `400000`. A smaller window compacts a long run often; nothing is lost, since every turn starts from `brief`
6. **The merge rule**: auto mode refuses a merge no person reviewed, so each pull request would wait for the owner. Checked after the intake, which gives the repositories (step 4)
7. **Remote Control for pushes**: pushes reach the phone only while Remote Control is connected and mobile push is on in `/config`. Without it, questions still wait in this session

### The Loop

Every turn this session runs, whatever woke it (the owner, the exit of `wait`, a resume, a compaction), is the same five moves:

1. **Brief**: run `orchestrate.mjs brief` and read it, with the notes (`runs.mjs notes --show`) for a pause or a stop of the owner. They are the only memory of the run
2. **Handle each event**: `events list`, then each event in order (see Events), then `events done <EV-n>...` for the handled ones. Then the `Next allowed actions` of the brief: questions to ask, open items to triage, stopped units to recover
3. **Start what is ready**: on a turn the owner typed, first open the missing workers (see Workers). Then each `start` action of the brief, in its order (see Starting a Unit)
4. **Wait**: start `orchestrate.mjs wait --run-dir <run-dir>` in the background. A new wait replaces the previous one, so start it even if one runs
5. **End the turn**: say in one or two lines what changed, and stop. The exit of the wait, or a message from the owner, starts the next turn

When the brief's next action is `tick-index`, the epic has milestones in other repositories and merged rows that nothing ticked: run the `unit add` it gives, and go on with the loop. The run ends when the brief's next action is `outcome` (step 8 of Instructions). When it shows nothing running, nothing to start, no question and no event, and still not `outcome`, every unit left is blocked: report it as in Output Guidance, and stop.

A message from the owner is handled at step 2 of the turn it starts: an answer, a correction, a change of priority, autonomy or limits, pause, stop, or a new task (see owner.md). A stop starts nothing new, even after a compaction or a resume (the notes hold it): the running children finish, and once `brief` shows no running child, step 9 ends the run with the status `canceled`.

### Events

- **`report`, `child-gone`, `quiet`, `pr-merged`, `pr-closed`**: `record --unit <id>`. On a `release` unit, `pr-merged` takes `unit retry <id>` instead: the release goes on. With `response.action` `none` the unit landed: release its worker (see Workers). Any other action is a recovery (see recovery.md): carry it out with `unit retry`, `unit add`, `decide`, `critical add` or a question, as the response says
- **A refused merge** (`record` names the case `merge-denied`): the pull request is ready, and auto mode did not let the child merge it. Give the owner the ways of `response.owner`, with a push when `question` is in `orchestrate.notify` (see recovery.md). Keep the worker: `child release` refuses it until the pull request merged
- **`permission`**: the child waits on a permission prompt. Ask the owner to answer it in that session (`child open <unit>` gives the command that opens it), with a push when `question` is in `orchestrate.notify`: nothing else unblocks it. Record nothing until it moves
- **`usage-limit`**: `record --unit <id> --case usage-limit --until <reset time>`. Start nothing until `limit-reset`
- **`limit-reset`**: the held units are offered again by the brief: start them
- **`queue`**: a child raised an item. Triage it: `decide` for a choice, `unit add` for a bug that blocks a unit, `queue defer` for the rest (see recovery.md)
- **`wait-done`**: `wait record <id> --result <file>`, with the state file the event names: an ended wait writes its outcome there. A `release` that did not end `done` is a recovery (see recovery.md)
- **`critical-cleared`**: the check of a critical stop passes: `critical clear <id> --by orchestrator`, then start what it held
- **`check-failing`**: a critical check failed five times in a row: tell the owner what is still missing
- **A heartbeat** (the wait printed no event): nothing happened; go on with step 3

### Workers

With the `desktop` launcher, or `auto` with the Desktop session tools, the children run in a pool of Desktop workers that the owner sees under this session. Desktop opens a session only on a turn the owner typed, and refuses over Remote Control on any other turn; it accepts messages and clears on any turn. The model of a worker never changes: the app can stop on a model change to ask the owner, which holds the whole run. So the pool opens at least 2 Opus workers and 1 Sonnet worker, and a unit takes a free one on its model:

- **Opening**: `child workers --orchestrator-model <model>` lists the `calls` that open the missing workers, each with its model. Make each call (in Claude Code, `mcp__ccd_session__start_session` with its `input`), then the `child started` command of its `then`, with the session ID and the worktree the app made. Do it on the launch turn, and again on each later turn the owner types, so lost workers come back. A call with a `cwd` opens a worker in the checkout of another repository. When the app answers that the repository must be trusted first, it shows one request at a time: tell the owner, and make that call again once they accepted it
- **Assigning**: `child start` picks a free worker on the model of the unit and returns its `calls`: send the brief (`SendMessage`). Never add a model change. The last attempt of a unit whose worker still holds it gets a clear call first: when it is refused, record it with `child refused <unit> --call clear`, and make the others. A refused message: `child refused <unit> --call message --reason '<error>' --permission-mode <mode>`, which starts a background child for the unit
- **Releasing**: once a unit is recorded as finished, `child release <unit>` returns the clear call (in Claude Code, `mcp__ccd_session_mgmt__clear_session`). Then `child cleared <unit>`, or `child refused <unit> --call clear --reason '<error>'`: a worker open on screen, pinned, busy or serving Remote Control cannot be cleared, and stays out of the pool until the next try. A paused unit keeps its worker
- **No free worker on the model**: `child start` gives the unit a background child and logs why. Ask the owner for a message when the pool should grow: their typed turn opens the missing workers
- **End of the run**: `child archive` returns the archive calls (in Claude Code, `mcp__ccd_session_mgmt__archive_session`) of the workers with nothing uncommitted

With the `background` launcher, or `auto` without the session tools, `child start` starts each child itself, and there are no workers to open, release or archive.

### Stall Check

With `--check`, run `orchestrate.mjs health` and nothing else of this skill: no preflight, no lock, no resume.

- For each run with `status: stalled` and `new: true`, send one push: what stalled, why (`reason`), and to resume it from the PC (`Orchestrator stopped: bakery-storefront, its session is gone. Resume it on the PC`). A stall with an `open` command waits on a prompt in the app: the push says to answer it there (`Orchestrator held: bakery-storefront, a call waits for your answer since 02:10. Open it on the PC`) A stall already reported is not pushed again
- Reply with one line per stalled or unknown run, with its `open` command when it has one, else its `resume` command, or `Every orchestrator works`. A run `abandoned` for over a week is only listed

The owner decides whether to resume: never start the command.

### Starting a Unit

For each `start` action of the brief, `child start <unit> --permission-mode <mode> --orchestrator-model <model>`, plus:

- `--session-tools` when this session has the Desktop session tools (in Claude Code, `mcp__ccd_session__start_session` is available)
- `--model <model> --effort <effort>` for a `fix` or `investigate` unit, from its difficulty (see recovery.md). A `ship` or `plan` unit takes `orchestrate.models` of its kind. On the last attempt of a unit, `child start` uses `orchestrate.models.last_attempt` whatever is given
- `<mode>` is the permission mode of this session (`auto` in Auto mode); `<model>` is this session's model family (`opus`, `sonnet` or `haiku`)

A `start` action marked `(wait start)` is a `check` unit, a `release` unit, or an `await-pr` unit whose pull request has not appeared: it gets no child. `wait start <id>`, then run the command it prints (`wait-for.mjs`, or `release.mjs`) in the background; its end is a `wait-done` event. Once the wait of an `await-pr` unit finds its pull request, the brief offers it again without the mark, and `child start` gives it a child that takes that pull request to merged. A closed `gate` waits for the owner to tick it in the epic index.

## Instructions

1. **Parse arguments**: read each option by its short or long name (`-a full-auto` or `--autonomy full-auto`, `--only=03-05` too), and the trailing `[request]`. An unknown `--autonomy` or `--launcher` value, a `--max-parallel` outside `1` to `4`, or no `[request]` on a new run is a usage error: report it and stop. With `--check`, do the Stall Check, then stop: the other steps do not apply. Done when every argument is read.
2. **Resume** (with `--resume` only): the run is `--run-dir`, else the `path` of `runs.mjs index --workflow esp-orchestrate --status running --limit 1`; none is a usage error. Run `orchestrate.mjs resume --session-id <id>` (in Claude Code, the session ID is `${CLAUDE_SESSION_ID}`). It takes the locks, keeps the children still alive and sends the others again. Tell the owner what it kept, restarted and lost in a few lines, then go to step 7: this turn is typed, so the lost workers are opened again. Each of its `restarted_waits` comes back as a `(wait start)` action of the brief: start it again as Starting a Unit says, with the same state file, so it keeps its deadline. Done when `resume` exits 0.
3. **Preflight** (see Preflight): `<repo-root>` is the git root of the current directory (`git rev-parse --show-toplevel`). Done when the first three checks pass and the warnings are noted for the start message.
4. **Run and intake**: create the run with `runs.mjs create`, write the request as given to `<run-dir>/request.md`, then `orchestrate.mjs init` with the long form of each option given (`--max-parallel`, `--autonomy`, `--launcher`, and `--only` only when the request is an epic index). For any other request, record the range for the follow-on run with `runs.mjs notes --append "--only <range> for the epic" --from operator --milestone orchestrator --run-dir <run-dir>`. Then the graph:
   - **An epic index**: `intake --epic <index> --record`. Its `warnings` go into the start message
   - **Anything else**: write the graph as intake.md says (one `ship` unit for a request that fits one pull request, one `plan` unit for a larger one, `adopt`, `check` and `await-pr` units for open pull requests and other repositories), then `intake --graph <run-dir>/graph.draft.json`, fix every error it lists, and run it again with `--record`

   Then `lock take --session-id <id>`, and `merge-rule --permission-mode <mode>` with the mode of this session. On `missing` or `unknown`, warn in the start message, with its `paste` in full, its `settings` path and its `reason`. Never write that setting: only the owner may widen what auto mode allows. Done when `intake` prints `recorded: true`, the lock is taken and the merge rule is checked.

5. **Pool**: `orchestrate.mjs pool`. Its `workers` is the pool size, and its `reason` and `apart` say why it is smaller than `max_parallel` allows. A request that must first become an epic has one `plan` unit, so the pool covers one unit: once the epic is read (see the Follow-On Run section of [intake.md](references/intake.md)), if `child workers` shows `missing` above 0, ask the owner for a message to open the rest. Done when the size and its reason are known.
6. **Start message**: tell the owner, in a few short lines (see Templates):
   - What will run: the epic or request, its units (or their count), the `--only` range, and what already landed
   - The autonomy level, and what it sends to the owner
   - The launcher, and how many units can run together and why (the pool `reason`)
   - How to look at a child: for each unit that runs, the `open` commands of `child start` or of the brief (`claude attach <id>`, `claude logs <id>`, the Desktop command). A first unit starts after this message, so its commands come with the line that says it started
   - With Desktop workers: they are cleared and reused from unit to unit, so a worker's history is short, and a finished worker left open on screen cannot be cleared and reused
   - How to steer: write to this session (an answer, a correction, pause, stop, a new task), and open a child on the PC for details. Pushes come only for the kinds in `orchestrate.notify`
   - The preflight warnings. A missing merge rule comes with the setting to paste, in a code block, and what happens without it: each pull request waits for the owner

   Done when the message is sent.

7. **Open the workers, then start**: with Desktop workers, open the pool now (see Workers): this is a typed turn. Only then start the first units, and go into the loop. Done when the workers are recorded with `child started` and the first units run.
8. **Loop** (see The Loop) until the brief's next action is `outcome`, or, under a stop of the owner, until `brief` shows no running child. Done when it is.
9. **Outcome and summary**: `orchestrate.mjs outcome`. Make the `child archive` calls, then `lock release --session-id <id>`. Write `<run-dir>/summary.md` per the summary template and its esp-orchestrate section (`status` is the outcome status, or `canceled` when the owner stopped the run, `pr: null`), with the decisions taken on a default first, then what did not land, then the deferred items: none of them is started without a request. Set `runs.mjs update --status <status>` with that same status, and push the end of the run when `finished` is in `orchestrate.notify`. Done when `runs.mjs check <run-dir>/summary.md` passes.
10. **Report** (see Output Guidance), ending with the reply.

## Output Guidance

Each turn of the loop ends with one or two lines: what changed, what runs, what waits for the owner. A child that just started comes with its `open` commands, in a code block. The final report has one line per unit, then the reply of decision-policy.md (Replies), built from the outcome:

```markdown
### Orchestrate: Bakery storefront (partial)

- **Run**: 6 milestones, ask-important, background sessions; 5 landed, 1 waits for the owner
- **01** Menu data: merged https://github.com/acme/bakery/pull/21
- **02** Order form: merged https://github.com/acme/bakery/pull/23, after a conflict fix
- **04** Payments: awaiting the owner, Q2 (keep the sandbox keys or switch to live), default a applied
- **Decisions on a default**: Q1 kept the old receipt layout (irreversible, high risk)
- **Deferred**: AO-4 slow image resize (not blocking), AO-6 flaky date test
- **Summary**: ~/.esp-skills/bakery/runs/2026-12-21-bakery-storefront/summary.md
- **Next**: answer Q2, or run the esp-orchestrate skill with `--resume --run-dir ~/.esp-skills/bakery/runs/2026-12-21-bakery-storefront`
```

```markdown
Status: needs-decision
Summary: 5 of 6 milestones landed; 04 waits for the payment keys decision.
Blockers: Q2 keep the sandbox keys or switch to live (https://github.com/acme/bakery/pull/27)
```

The reply status comes from the outcome status: `merged` is `done`, a run with a unit waiting for the owner is `needs-decision` (each question in `Blockers:`), `halted` and `failed` stay as they are, `canceled` (an owner stop) is `done` with the units not started named in `Summary:`, and `partial` is `failed` otherwise. For a run that did not land every unit, name the stopped units with their reasons, the pull requests left open, and the resume command.

## Templates

The start message, short enough for a phone screen:

```markdown
Orchestrating **Bakery storefront**: 6 milestones (01 already merged), at **ask-important**: scope, product, irreversible and repeated-failure decisions come to you, with a default applied meanwhile.
**Background sessions**: at most 2 milestones can run together (02 and 03 share src/cart.js).
**Steer** by writing here: an answer (`Q1 b`), a correction, `pause`, `stop`, or a new task. To look at a child on the PC, use the commands that come when it starts (`claude attach a1b2c3d4`).
Warning: Remote Control is off, so no push reaches the phone.
```
