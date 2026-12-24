# esp-orchestrate Design

## Overview

`esp-orchestrate` takes one request to merged code: an epic, a prompt, a document, a task list, a GitHub issue or an open pull request, possibly across several repositories. It runs in a session the owner starts on Claude Desktop or the phone, and that session never does the work: it starts one child session per unit, ends its turn, and wakes when a script sees something happen. It answers each failure, question and discovered bug with a decision, asks the owner only what the autonomy level sends to them, and reports what landed.

It stays thin: `esp-ship` keeps owning one task, one branch, one pull request, and `esp-epic` owns the planning of an epic. `esp-orchestrate` owns the graph, the order, the child sessions, the recoveries, the waits, the git housekeeping and the combined report.

`preflight -> intake -> pool -> open workers -> start ready units -> wait -> (event wakes the session) -> brief -> record, decide, start -> wait -> ... -> outcome -> summary`

## Goals

- One session for a multi-PR, multi-repo task: implement, open the pull requests, resolve every review comment, merge, clean up the local branches
- A session that decides and children that work: the orchestrator reads no source code, runs no test and edits no file, so its context stays small over a long run
- Steerable from the phone: questions and pushes reach the owner, and an answer, a correction or a new task is a message in the same session
- Waiting costs no tokens: a script sleeps until something happens
- Resumable from files after a compaction, a restart or a usage limit

## Non-Goals

- Rollback of merged units: a partial run reports what landed, it never reverts on its own
- Running in Codex: child sessions and the Desktop session tools exist only in Claude Code, so the skill stops there
- Wider permissions for a child than the orchestrator has

## Inputs and Intake

The `[request]` can be any of:

- An epic index (from `esp-epic`): `intake --epic <index>` builds the graph of its milestones, with the state of each read from GitHub and its esp-ship run, and the gates and parallel work the index declares
- A request that fits one pull request: one `ship` unit
- A request larger than one pull request: one `plan` unit, whose child plans an epic with `esp-epic`; a follow-on run then ships that epic
- Open pull requests and work in other repositories: `adopt`, `await-pr` and `check` units

Except for an epic, the session writes the graph itself (`graph.draft.json`), and `intake --graph` validates it: IDs, kinds, dependencies, cycles, files, resources and settings. Each repository resolves from `orchestrate.repos`, the project, or a sibling directory whose `origin` matches.

## Units

A unit is one node of the graph. Each unit has an `id`, a `kind`, a `repo`, `depends_on`, the `files` and `resources` it touches, and kind-specific fields.

| Kind          | What it does                                                                          | Runs through                            |
| ------------- | ------------------------------------------------------------------------------------- | --------------------------------------- |
| `ship`        | One milestone or one request, to a merged pull request                                | A child running `esp-ship`              |
| `plan`        | Plans a request too large for one pull request as an epic                             | A child running `esp-epic`              |
| `fix`         | Repairs what blocks other units (a broken base, a shared bug), added during the run   | A child, on a branch or its own PR      |
| `investigate` | Answers a question before a fix, read-only, with a `result.md`                        | A child                                 |
| `adopt`       | Takes over a pull request that is already open: wait, fix review, merge               | A child running `esp-ship --pr <url>`   |
| `await-pr`    | Waits for a pull request to appear (matched by head branch or author), then adopts it | `wait-for.mjs`, then a child as `adopt` |
| `check`       | Polls a command until it succeeds or times out (release run, registry version)        | `wait-for.mjs`                          |
| `gate`        | An owner checkbox of the epic index                                                   | The owner                               |

Per-unit settings: `merge` (`auto`, `human`, `none`; default the run's merge policy), `review` (the `esp-ship --review` mode), `reviewers`, `max_rounds`, `draft`, `branch`, `checks` (`required` or `none-expected`) and `timeout_minutes` (waits).

### Example Graph

A library publishes shared presets, then an app switches to them:

```mermaid
graph TD
  A[adopt: lib PR with the presets and a changeset] --> B[await-pr: Version packages PR]
  B --> C[check: release workflow + packages at 0.1.0]
  C --> D[ship: app consumes the published presets]
```

## Execution Model

### Options Considered

1. **One background subagent per unit, invoking `esp-ship` through the Skill tool**: a fresh context per unit, but a subagent cannot ask the owner, its permission prompts land in the orchestrator, the depth limit leaves no room under esp-ship's own subagents, and the orchestrator holds its turn while it waits for a reply
2. **The orchestrator runs every unit's `esp-ship` loop inline**: no nesting, but the context grows with every unit and units never run in parallel
3. **One child session per unit**: a top-level Claude Code session with its own context, its own subagents and its own permission prompts, which the owner can open and talk to

### Decision

Option 3. A child is either a Desktop worker or a background session, chosen by `--launcher`:

- **Desktop workers** (`desktop`, or `auto` when the session has the Desktop session tools): a pool of sessions the owner sees under the orchestrator. Desktop opens a session only on a turn the owner typed, so the pool is opened on the launch turn and on each later typed turn. A worker gets a unit by a message. Its model never changes, since the app can hold the whole run on a question about it: the pool opens at least 2 Opus workers and 1 Sonnet worker, and a unit takes a free one on its model; once its unit is recorded, it is cleared and reused. A worker open on screen cannot be cleared, and stays out of the pool until the next try
- **Background sessions** (`background`, the default, or `auto` without the session tools): `claude --bg` in a worktree of the unit's repository, started by the script itself on any turn. A unit gets a background child when no worker on its model is free, logged as a decision

The pool size is `min(max_parallel, peak) + pool_spare`, and at least 3: the peak is the most units that can run together, given their dependencies, their files and their resources.

### The Child Contract

Each child gets a short brief (`brief-child.mjs`, at most a screen): the unit, its run directory, the skill to run with its flags, the relevant decisions and notes, its time limit, and the one command that reports its end. The child reports its end with `orchestrate.mjs report`, which writes `<run>/reports/<id>.json` with a status of its kind (`merged`, `done`, `paused`, `awaiting-human`, `halted`, `failed`), its pull request and a summary. An investigation also writes `result.md`. Anything it finds outside its unit goes into the queue (`queue add`), never into its own pull request.

### Waking Without Tokens

`orchestrate.mjs wait` runs in the background and sleeps, with no model, until an event:

- `report`: a child wrote its report
- `child-gone`, `quiet`: a child session ended, or nothing moved in its transcript and run for `quiet_minutes`
- `permission`: a child waits on a permission prompt
- `usage-limit`, `limit-reset`: the account reached its limit, and the limit reset
- `pr-merged`, `pr-closed`: a unit's pull request changed on GitHub
- `queue`: a child raised an item
- `wait-done`: a `check` or `await-pr` wait ended
- `critical-cleared`, `check-failing`: the check of a critical stop passes, or keeps failing

The exit of the wait starts the next turn. Every turn is the same five moves: `brief`, handle each event, start what is ready, start a new wait, end the turn.

### Parallelism

- Up to `max_parallel` children run at once (`1` to `4`)
- A unit is ready when its dependencies are `merged` or `done`, no running unit shares its files or resources, and no usage limit or critical stop holds it
- `--only <range>` restricts an epic to some of its milestones

## Recovery

`record --unit <id>` reads what a child came to, from its report, its esp-ship run, its session and GitHub, and returns one response: `none` (landed), `resume`, `fix`, `investigate`, `decide`, `ask-owner`, `wait` or `critical-stop`. The cases are `paused`, `time-budget`, `conflict`, `verification`, `ci`, `pr-blocked`, `merge-wait`, `decision`, `died`, `quiet`, `permission`, `merge-denied`, `usage-limit`, `critical`, `failure` and `repeated-failure` (the last attempt that follows `max_recoveries` recoveries of one unit failed too). A unit lands only through `record`, which checks the merge on GitHub.

A stopped unit blocks only its dependents: independent units still finish, and `unit retry` or a `fix` unit added with `--blocks` sends it again once its cause is gone. A merged unit is never reverted.

## Autonomy

`--autonomy` sets who decides:

- `ask-all`: every decision goes to the owner, and its unit waits
- `ask-important` (default): the kinds in `orchestrate.ask_on` (scope, product, irreversible, repeated failure) go to the owner; the recommended default is applied at once, and a later answer is applied where the work stands
- `full-auto`: nothing is asked; each decision is made and logged

At any level, some things never take a default: an owner gate, an open critical security finding, a force-push outside a task branch, a bypassed branch rule, and anything only the owner can do (billing, a login, a secret). Those are critical stops (`critical add`): the units they hold wait, a check command clears them when it passes, and the rest of the run goes on.

Questions are plain text, numbered (`Q3: a, b or c`), with a push for the kinds in `orchestrate.notify`. The orchestrator never uses the session's question tool: it holds the turn open, and the run would stop handling events meanwhile.

## Run Directory

One parent run, with each unit's run nested inside it:

```text
<runs.root>/<date>-<slug>/
  run.json              parent run (workflow: esp-orchestrate)
  orchestrate.json      orchestrator state, owned by orchestrate.mjs
  graph.json            the task graph
  request.md            the original request
  decisions.jsonl       orchestrator decisions
  notes.md              facts and operator corrections passed to the children
  waits/<id>.json       wait clocks, so a resumed wait keeps its deadline
  housekeep/<id>.json   the housekeeping result of a merged unit
  reports/<id>.json     the report of a unit's child, written by orchestrate.mjs report
  units/<id>/           the unit's run: a full esp-ship run for a pull request unit, result.md for an investigation
  summary.md            combined summary
```

`runs.mjs create --parent <dir>` records the link both ways. `esp-recap` lists the units under their parent and reads their decisions.

## State and Resume

`scripts/orchestrate.mjs` is the only writer of `orchestrate.json` and `graph.json`, like `ship.mjs` for `ship.json`. `brief` prints the whole run in a short text, with the next allowed actions, so every turn starts from the files and a compaction loses nothing. A lock (`lock take`) keeps one orchestrator per run and per epic, and `lock --epic <index>` tells a ralph loop whether an orchestrator holds the epic.

`--resume` rebuilds the run after a restart: `resume --session-id <id>` takes the locks, keeps the children still alive, lands the units whose pull request merged meanwhile, and sends the others again where their files say they stopped. A wait marked started restarts with its state file, keeping its deadline.

## Git Housekeeping

When `record` (or `resume`) lands a merged unit, it runs `housekeep.mjs` in the same call, so housekeeping needs no turn of the session. In the unit's repository checkout:

1. Check out the base branch and fast-forward it to `origin/<base>`. A checkout with uncommitted changes, or on a branch of other work, stays where it is: only its local base branch moves
2. Delete the local task branch once `gh pr view` reports it merged (squash-safe, never `git branch --merged`)
3. Remove the worktree of a background child and of the unit's esp-ship run (their setup links first)

The esp-ship run of the unit already tidied what is its own (`ship.mjs cleanup`): its task branches, and its merged branch in the worktree of the child, which it leaves detached at the new base. The main checkout is left to this step, so the children of a run never race on it.

Later branches are not updated here: each child merges the base into its own branch before it opens or updates its pull request. A Desktop worker keeps its worktree: the app owns it. A dirty checkout keeps its changes, and the outcome names it (`dirty`), with any housekeeping that failed (`housekeeping_issues`). A failure never stops the landing. `orchestrate.housekeeping: false`, or `init --no-housekeeping`, skips it.

## Outcome

Statuses: `merged` (every unit landed), `partial` (some units landed, others stopped or blocked), `awaiting-human`, `halted`, `failed`. The report lists each unit with its kind, repository, pull request, merge commit or stop reason, the decisions taken on a default, the deferred items, and the resume command.

## Known Risks

- ⚠️ **Required checks on bot pull requests**: when the base branch requires checks, a pull request opened with `GITHUB_TOKEN` never starts them and cannot merge. A unit whose pull request cannot merge is a critical stop, with the blocking condition from `esp-merge` in the report
- ⚠️ **Desktop opens sessions only on a typed turn**: the pool is opened on the launch turn and refilled on each turn the owner types; in between, a unit with no free worker gets a background child
- **Trust**: a child cannot start in a folder whose trust prompt was never accepted, so preflight checks it
- **Permission prompts**: a child blocked on a prompt waits for the owner in that session; it is never relaunched with wider permissions. A merge that auto mode refused is the same: only the words of the owner in that session, a merge on GitHub or a rule in their own settings unblock it, never an approval passed on by the orchestrator

## Configuration

The `orchestrate` section:

- `repos` (`{}`): `owner/name` -> local path
- `max_parallel` (`3`), `pool_spare` (`2`)
- `autonomy` (`ask-important`), `ask_on` (`scope`, `product`, `irreversible`, `repeated-failure`)
- `launcher` (`background`), `models` (the model per child kind), `quiet_minutes` (`45`), `max_recoveries` (`2`)
- `notify` (`question`, `critical`, `finished`)
- `wait.timeout_minutes` (`60`), `wait.interval_seconds` (`30`)
- `housekeeping` (`true`): the steps of Git Housekeeping

No run-level budget (wall-clock or tokens): each child keeps the limits of its own skill, and the waits keep their timeouts.
