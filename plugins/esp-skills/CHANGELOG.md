# Changelog

## 0.21.0

- Runs and worktrees are grouped per repository by default: `~/.esp-skills/<repo>/runs` and `~/.esp-skills/<repo>/worktrees`. The config file stays at `~/.esp-skills/config.json`
- `runs.root`, `worktrees.root` and `recap.roots` accept `{repo}`, the name of the repository
- Nothing is moved: runs and worktrees in the old `~/.esp-skills/runs` and `~/.esp-skills/worktrees` are still read and cleaned up. To keep the old layout, set `runs.root` and `worktrees.root` to those paths
- New `runs.mjs root` prints the resolved roots of a repository, and `orchestrate.mjs health` returns `roots` (a list) in place of `root`
- New `esp-cleanup` skill deletes the old files of finished runs in every repository, by hand or as a scheduled job (`--schedule`). `runs.heavy_retention_days` (14) is the age for everything but the base files, and `runs.retention_days` (now enforced, 365 instead of 90) the one for the whole run. No other skill deletes run files
- Codex: allow `~/.esp-skills` in `writable_roots`, since the two old entries no longer cover new runs
- A plan sizes a milestone for a builder of 250k to 300k tokens, with one automatic compaction at most. The session budget of `esp-ship` (`ship.session`, the pause) is gone; older configs still load
- New `ship.gates_scope: ci` leaves the build and the tests to CI: only the tests a plan marks `(heavy)` and one selected check run locally, and the pull request names what did not run
- `esp-orchestrate` runs its children in the background by default (`orchestrate.launcher`), and shows the command that opens each one. A Desktop pool opens workers of several models and never changes the model of one. `health` reports a tool call pending for over 10 minutes, and a run says once when a newer plugin version is installed
- `esp-ship` imports a task list by script, reviews only the fix in round 2, and splits long waits into slices (`--max-seconds`)
- Checks still failing at the end of a run go to `~/.esp-skills/<repo>/open-failures.json`: the next run imports them and its agents consider them (new `ship.mjs open-failures`)
- A run becomes `merged` when a person merges its pull request later, and records the repository from `origin`. The worktree of a child stays until the child ended or reported
- `esp-retro` counts only the sessions that worked on a run, and lists the others apart. A child brief shows the notes of its unit in full
- `esp-pr` takes a `--title`. A verifier accepts commits of others that touch no file of the milestone, and the run lists them before a push
- `esp-ship` loads less at the start: the parallel batches, the checkpoints and the report have their own references

## 0.20.0

- `esp-ship` tidies up after the merge: the new `ship.mjs cleanup` brings the checkout to the new base and deletes the local branch, the task worktree and leftover task branches. Uncommitted changes and unmerged work always stay. It also works later, after a merge by a person or a queue
- Parallel milestones of a run are built on their own branches and merged into the branch of the run as soon as each one is verified (`ship.mjs milestone worktree` and `integrate`), instead of cherry-picked at the end of the batch. One builder resolves a conflict and a fresh verifier checks it, and an interrupted or failed milestone continues in its worktree instead of starting over
- `esp-epic` looks for parallel work at two levels, the milestones of the epic and the tasks of each milestone, without forcing it, and shows both as generated Mermaid graphs: `### Milestone Map` in the index and `### Task Map` in each plan (new `orchestrate.mjs map` and `plan.mjs map`)
- A moved base is merged into the branch, before the pull request opens and while it is open. Only a pull request that lands by rebase is still rebased and force-pushed
- `housekeep.mjs` handles a dirty checkout (it keeps the changes and still removes the merged worktree and branch), a base checked out in another worktree, and a checkout on other work (`--keep-other`, used by `esp-orchestrate`)
- `esp-orchestrate` checks at the start that auto mode lets its children merge, and warns with the exact setting to paste when no rule covers a repository (new `orchestrate.mjs merge-rule`). The README has the setup of a computer, with the CI to require on GitHub
- A merge that auto mode refused is its own case (`merge-denied`): the owner answers in the session of the worker, merges on GitHub or adds the rule. An approval is never relayed, and the worker is kept until the pull request merged
- `child start` changes the model of a worker only when it runs another one, since the app can stop to ask the owner. `child started` takes the `--model` the worker was opened with

## 0.19.0

- An epic can span several repositories. The optional `## Repositories` section of its index lists the milestones of the other ones; each unit then gets its own checkout (`orchestrate.repos`, or a sibling folder), the Desktop workers open in each repository, and a milestone of another repository never ticks the index: a later one does
- New `release` configuration (`branch`, `workflow`, `checks`) for a library that publishes through a version pull request, and new `release.mjs`: before a milestone that needs merged library work, `esp-orchestrate` waits for the version pull request, merges it once its CI passed and waits for the packages, with no session. The brief of the next milestone gives the published versions
- `esp-epic` plans such an epic: it explores each repository, writes the section, puts the library milestones first with their changeset, and proposes the `release` configuration. The README shows how to set a library up
- CI that GitHub holds for an approval (a pull request opened with `GITHUB_TOKEN`) is no longer read as "no checks": the review wait ends at once, `esp-merge` refuses to merge (`ci-approval`), and `esp-orchestrate` asks the owner (`ci-held`), then goes on by itself after the approval
- `esp-ship` no longer stops at the first blocked merge: `ship.mjs pr-loop --after merge` sends failing checks, unresolved threads and requested changes back to a fix round, up to `fix-review.max_ci_attempts` (2) attempts. `--resume` gives the attempts again instead of only retrying the merge, and `--resume --project-dir <worktree>` continues the run in the worktree that holds its branch
- `esp-orchestrate` answers a pull request that still cannot merge (`pr-blocked`) with one fresh worker before it asks the owner, and one with pending checks or a moved base (`merge-wait`) with a resume
- Recoveries of a unit restart when it advances. After `orchestrate.max_recoveries`, a last attempt runs on `orchestrate.models.last_attempt`; a `repeated-failure` then waits for the owner at `ask-important`, since no default is left to apply
- A conflict fix gets the branch even when a stopped child's worktree still holds it, and the unit finds the fixed branch when it resumes
- Only a message written by Claude Code counts as a usage limit: a child that mentions one no longer holds the run
- `record` lands a unit whose blocked pull request the owner merged, and drops the fixes only it waited for
- New `esp-orchestrate --check` and `orchestrate.mjs health`: a push when an orchestrator stalled, for a scheduled task. A permission prompt of a child also sends a push
- `esp-fix-review` offers a failing check left `open` again, with its last diagnosis
- Builder and retro measurements: a subagent's time counts from its first model call (it could start an hour early), `esp-retro` flags only the subagents that were really cut (one that delivered its report is finished, one handed new work that never reported again is cut), and `milestone agent` refuses a builder that has not returned, whose usage would be the one of its first calls
- A killed milestone attempt (a session limit, a reboot) no longer uses one of the milestone's attempts: `milestone start` begins it again for free, at most three times. Two kills could halt a run whose work was fine
- New `ship.gates.fix`: a command (e.g., `npm run lint -- --fix`) that runs once before the full gates and commits what it changed, so a formatting miss no longer costs a fixer subagent
- New optional builder context limit, `ship.builder.limit_tokens` (Claude Code, `null` by default: automatic compaction does the job): a builder that finishes a task past it commits what passes and replies `partial`, and a fresh builder finishes the milestone in the same commit, without using an attempt
- A conflict with the base before the pull request no longer stops `esp-ship`: `base-sync --record --result conflict` returns `fix`, one builder merges `origin/<base>`, resolves and runs the full gates (`--result merged`), and the task waits for a person only when that builder fails. `esp-merge` merges the base again, instead of rebasing, into a branch that holds such a merge
- `esp-plan`, `esp-epic` and the epic reviewer size a milestone by its builder's context (Milestone Size in `plan-format.md`): rules and content before the wiring, a search as its own milestone with a limit and a fallback, and no reviewer score as a criterion of the builder
- `esp-builder` states that it reads, searches and changes files with the file tools (File Access), over the auto mode advice of recent Claude Code versions to do file work through Bash

## 0.18.0

- `esp-orchestrate` is now a session loop: one Claude Code session on Desktop or the phone reads the run with `brief` on every turn, starts each ready unit as a child session (a pool of reusable Desktop workers, or background sessions), sleeps in `orchestrate.mjs wait` until something happens, and answers a failure with a recovery or a decision instead of a stop. Its options are `--autonomy`, `--max-parallel`, `--launcher`, `--only` and `--resume`. It takes an epic, a prompt or document that fits one pull request, a larger request that first becomes an epic, or open pull requests across repositories
- The engine behind it: the epic graph (`intake --epic`), `schedule` and `pool`, the queue with `decide` and `answer`, `record` and `unit add|retry`, child briefs and reports, usage-limit and critical-stop handling, and `resume` after a crash or a reboot. `orchestrate.max_parallel` defaults to `3` and effort `XS` maps to a `trivial` complexity. Scripts reject an unknown option and exit 2 instead of ignoring it
- Worktree setup: `worktrees.setup` and `.worktreeinclude` prepare each new worktree (copied files, linked folders, commands), and every worktree removal goes through `worktree-setup.mjs --remove`, which unlinks first (`git worktree remove` can delete the files behind a link on Windows). An orchestrator run reads the setup committed on the base branch (`--config-ref`), so a setup merged by one milestone applies to the next ones
- Epics carry an optional `## Parallel Work` section (`**Mode**`, then the exclusive resources by milestone). Milestones overlap only when they are independent, their `**Files**` lists are disjoint and no resource is shared
- `esp-epic` writes for the orchestrator first: the question rounds ask for resources, ignored files and owner gates, the index gets its `## Parallel Work` section, the written index is read with `intake --epic` and `pool --epic`, and the report shows the parallel limit and the milestones that cannot overlap. The ralph loop prompt stays as the fallback runner
- Epic lock: `esp-orchestrate` takes `<runs.root>/.locks/epic-<slug>.json`, and the new `orchestrate.mjs lock --epic <index>` reports it (JSON, exit 1 while a live orchestrator holds the epic, or when the session list cannot be read). The ralph loop prompt runs it first in every iteration, and ends the loop when the epic is held or the lock could not be checked. The check runs only between iterations, and a prompt written before this version never runs it: stop a running loop before you start the orchestrator
- New setup guide, `docs/orchestrator-setup.md`: the Desktop and phone settings, keeping the PC awake, a first run, and the fallback loop
- Breaking: the unit modes of the previous orchestrator are removed: the `build` unit kind, plan approval, `orchestrate.unit_mode` and `orchestrate.write_back` (both are now ignored when a config or a snapshot is read), the `next`, `approve` and `housekeep` commands, and the `unit start|done|failed|blocked` commands of `orchestrate.mjs`. Housekeeping runs inside `record` and `resume`. A run started by an older version cannot be resumed: start a new one

## 0.17.0

- The session writes the pull request description of a run, and no script generates it: a summary, the changes by theme, the decisions that matter to the reader under `Critical`, `Major` and `Medium` with their alternatives, and the open follow-ups by category. Entries are checked against the final commits, so fixed follow-ups and reversed decisions are dropped (`references/pr-description.md`)
- New `runs.mjs pr-material` (what to write from) and `runs.mjs pr-check` (the format, and no high-risk decision or follow-up left out without a reason in `pr-coverage.json`)
- esp-ship writes the description before it calls esp-pr, and updates it before the merge instead of regenerating it, so manual edits stay. An adopted pull request keeps its description
- Breaking: `runs.mjs pr-body` and `ship.mjs pr-body` are removed. `pr.body_sections` defaults to `summary, changes, decisions, follow-ups`; `milestones` is read as `changes` and `review-resolution` is ignored

## 0.16.1

- `esp-ship --resume` retries what blocked the run: it lifts any stop (`failed` included) or halt and restores the phases it skipped, gives the halted milestone, or the one that exhausted its attempts, one more attempt with its last failures, gives exhausted inline gates and final-gates fixer rounds one more try, and restarts the wall-time budget. Each change is logged as an operator decision, and the output lists what was lifted (`lifted`) and retried (`retried`)
- A halt records the phases it skipped (`halt.unfinished`), so a resume restores them
- A resume also clears what kept a resumed run from merging or retrying: it sets the run status back to `running` and lists the lifted Halt decisions in its `refs` (the merge guard), retries the post-rebase gates that failed, and runs a fresh internal review round after a `critical-security` halt
- The esp-epic loop prompt resumes a halted or failed milestone once its `Merge blocked` entry is resolved, instead of asking the owner to delete the run directory

## 0.16.0

- New `esp-prd` skill: a product requirement document for a bug, chore, story, epic or product, written for a product owner who may not be technical. It sizes the request, explores the code, the web and the sources with zero to five explorers, runs question rounds in plain language only on what the inputs leave open (feasibility questions can be deferred to engineering), confirms a short summary of its understanding with the user, and writes a PRD with requirement IDs, product decisions and the alternatives considered. `--edit` refines an existing PRD or works through its open questions
- esp-epic writes a technical design (`design-<slug>.md`: architecture, technical decisions, rejected alternatives) before it splits the work, and `--design-only` stops after the design for an approval. A PRD is settled input: its questions for engineering are answered and every requirement is covered, deferred or decided against
- One questions document per request (`questions-<slug>.md`) holds only open questions: an answer becomes a decision in the PRD or the design, by its nature. The epic loop records blocked milestones there when the repository has no ask-human document
- Shared references: `requirement-docs.md` (folder, IDs, decision entries, questions document) and `question-rounds.md` (how a planning skill asks and records answers)

## 0.15.1

- esp-ralph targets task lists, one task per iteration (an improvement backlog, a findings document, a small plan): a workflow iteration is a subagent and cannot spawn subagents, so each unit is work one agent does alone. The tracker example is an improvement backlog
- Breaking: esp-ralph's `ship` preset is removed; an epic (one esp-ship pull request per milestone) is refused with a pointer to esp-epic and agentic-forge's ralph loop. `--allow-subagents`, `ralph.allow_subagents` and the workflow's `allow_subagents` arg are removed: they only switched iterations to `general-purpose` agents, which cannot spawn subagents either
- esp-epic writes its loop prompt for agentic-forge's ralph loop only (`af run ralph-loop`), whose iterations are top-level sessions that run esp-ship with its builder and verifier subagents; `--runner` is removed

## 0.15.0

- New `esp-epic` skill: plans work that spans several pull requests as an index, one plan per pull request (a task list esp-ship imports as is) and a loop prompt that ships one milestone per iteration with esp-ship, after explorer subagents and question rounds with the user; a reviewer subagent checks the written plans (`--skip-review` to skip), `--epic` updates or realigns an existing epic, and `--runner` writes the prompt for esp-ralph (default) or agentic-forge's ralph loop
- esp-iterator never merges by hand, but a skill the task delegates to (esp-ship) merges under its own checks
- The loop plan structure (`loop-plan.md` and its examples) moves to the shared `references/`, used by esp-epic and esp-ralph

## 0.14.1

- `esp-ship --resume` on a run whose session ended without recording a stop (a usage limit, a crash, a closed terminal) counts the time since the run's last state update as paused, logs it as a decision and returns it as `interrupted`, so the wall-time budget no longer halts a run on the idle gap

## 0.14.0

- New `esp-retro` skill and `scripts/retro.mjs`: how runs and sessions performed, with context against a soft and hard budget (300k/400k), tokens, durations, end reasons, cut agents, usage limits, tool errors and leftover probes, written up with improvement tasks
- Builder reuse defaults match measured milestones: `ship.reuse.limit_tokens` 300000 and `cost` 90000/170000/250000, and the cost rises to the median context growth the run measured for that complexity (`cost_source: run`)
- Main session budget: with `--session-id` (Claude Code), `next` and `milestone next` measure the session's own transcript and return `pause` past `ship.session.limit_tokens` (350000); the run stops `paused` and `--resume` continues it in a fresh session
- Token telemetry: `milestone agent` and `milestone finish --verifier-agent-id` record each builder's and verifier's context growth and tokens in `state.json`, summed into `run.json` `budgets_used`
- Interrupted builders: one short progress line per task (`milestone progress`) reaches the builder of the retry; `milestone start` deletes untracked `zz-*` probe files, and builders name every probe so
- Carried failures: a check a builder sees failing outside its scope (`failing-check` discovered item, or `milestone carry`) is re-run after each later milestone until it passes
- Builders read and edit files with the file tools, keep the shell for commands with capped output, and never rewrite source files with `sed` or scripts
- esp-ralph checks a plan against a loop plan structure (index, rules for agents, milestone documents with importable task lists) and adapts it with the user before it builds the prompt; a new `ship` preset runs one esp-ship pull request per iteration and resumes a run a cut iteration left unfinished

## 0.13.1

- Task lists accept short package IDs (`T1`), read `**Requirements**` as the tasks and `**Effort**` sizes (`S`, `M`, `L`) as the complexity
- An imported plan names its source in a `## Source Document` section; esp-ship passes the plan path to each builder, which reads the plan context and the source document's shared sections (decisions, required reading)
- Builder reuse measures the builder's context from its Claude Code transcript (`agent-<id>.jsonl`), and falls back to the reported or estimated usage elsewhere; `milestone reuse` returns `used_source`
- A package's Tasks and Requirements sections are combined instead of the last one replacing the other
- esp-plan fills a missing validation from the repository's test guidance, never with a command that guidance forbids

## 0.13.0

- The review wait detects a reviewer's reactions on the pull request description: `fix-review.wait.reviewers.<name>.reactions` (`done`, `in_progress`), set for Codex by default
- A requested reviewer with no activity on the pull request `fix-review.wait.absent_minutes` after the first wait (default 10, `--absent-minutes`) is marked `absent` and stops blocking the wait
- `esp-ship --resume --reviewers <names>` replaces the reviewers recorded in `ship.json`; `next` hands them to the wait
- Per-repository reviewers: this repository sets `fix-review.wait.default_reviewers` to `["codex"]` in `.esp-skills/config.json`, and the README documents the setup

## 0.12.6

- The `low` risk level is restricted to routine and mechanical choices (track, routing, model, spawn, review gate, A-Fix, clear Rejects); every B-Decide is at least `medium`, and esp-plan and the inline track log it so
- The pull request body lists only the `medium` and `high` decisions; low-risk decisions stay in `decisions.jsonl` for `max_risk`, the review gate and esp-recap

## 0.12.5

- Codex metadata: every shipped skill has an `agents/openai.yaml`
- `docs/install.md` holds the Claude Code and Codex install, update and tag-pinning commands, copied into the root and plugin READMEs
- The plugin README gains the invocation syntax for both harnesses and a harness support matrix, and documents the Codex settings for unattended runs
- `plugin.json` is the single version source: `marketplace.json` carries no version and `release.yml` reads `plugin.json`
- `pnpm validate` checks the Codex metadata, the version sync and the install copies

## 0.12.4

- Harness-neutral skill content, so the skills read the same in Claude Code and Codex:
  - Agent prompts and skills name actions instead of Claude tools, use bare skill names, and carry the argument fallback line; subagent, background and chaining steps have a sequential fallback
  - `references/model-selection.md` holds a per-harness Tiers table; `ship.mjs --model` accepts a Claude alias, a tier (`low`, `medium`, `high`) or a harness model name, and `orchestrate.mjs` returns bare skill names
  - esp-codex refuses to run inside Codex; esp-ralph declares a `compatibility` line and refuses outside Claude Code

## 0.12.3

- Paths without `${CLAUDE_PLUGIN_ROOT}`, so script-backed skills also run in harnesses that do not expand it:
  - Skills and skill references name the shared scripts and references with paths relative to the file that holds them, and resolve them to absolute paths before running a command
  - Shared references name the scripts relative to the plugin's `references/` directory
  - Agents take the plugin root from their caller and name plugin files as `<plugin-root>/...`; in Claude Code, an agent spawned without one still finds it in `${CLAUDE_PLUGIN_ROOT}`
  - esp-ralph-loop: every iteration prompt carries `Plugin root: <path>` when `plugin_root` is given
- The skill and agent templates state the path convention and keep Claude variables to `In Claude Code,` notes

## 0.12.2

- Portable skill authoring, so one skill source runs in Claude Code and Codex:
  - The skill template gains PORTABILITY rules (actions instead of tool names, paths relative to the skill, bare skill names, the question and subagent wording, model tiers, a fallback for Claude Code-only features), strict YAML guidance, and an argument fallback line for harnesses that do not substitute `$ARGUMENTS`
  - esp-create-skill writes skills to those rules, adds `agents/openai.yaml` for user-invoked skills, and reports the Claude Code and Codex invocation
- esp-orchestrate: `agents/openai.yaml` keeps Codex from invoking it implicitly, matching `disable-model-invocation: true`
- esp-iterator: the frontmatter description is quoted, so strict YAML parsers load the agent

## 0.12.1

- esp-merge: `merge-ready.mjs` treats the rulesets API 403 "Upgrade to GitHub Pro" of a private repository on a free plan as no rulesets, as it does a 404, so the merge no longer stops there; any other 403 still fails

## 0.12.0

- Added the `esp-orchestrate` skill (**Beta**): takes a change that spans several pull requests or repositories to merged code. Intake writes a master plan and a task graph of `build`, `adopt`, `await-pr` and `check` units; each pull request unit runs as an esp-ship child run under `units/<id>/`, waits run in the background, local checkouts are tidied after each merge, and a last unit ticks the source task document. A stopped unit blocks only its dependents, and the run ends `partial`
- Added `scripts/orchestrate.mjs` (`init`, `intake`, `approve`, `next`, `unit`, `wait`, `housekeep`, `resume`, `outcome`): the run state (`orchestrate.json`), the task graph (`graph.json`) and the next action, read from the files so a run resumes from disk
- Added `scripts/wait-for.mjs`: waits until a command exits 0 (`command`) or a matching pull request exists (`pr`), with a deadline kept across restarts (`--state`)
- Added `scripts/housekeep.mjs`: after a merge, fast-forwards the base, removes the run worktrees, deletes the merged local branch and rebases later branches; never pushes, and leaves a dirty checkout alone
- New `orchestrate` config section: `repos`, `unit_mode`, `max_parallel`, `wait.timeout_minutes`, `wait.interval_seconds`, `housekeeping`, `write_back`
- Runs: new terminal status `partial`; `runs.mjs create --parent` links a parent and a child run both ways, and `runs.mjs index` lists the child runs under `units/<id>`
- esp-recap nests child runs under their parent in `collect` and `show`, tags `risks` and `sources` items with their `parent`, and reads one unit with `show <parent-id>/<unit-id>`
- esp-ship:
  - Model invocation is allowed, with a description written for it
  - `-p|--pr <url>` adopts an open pull request: its head branch, then the review wait, the fix rounds and the merge
  - `-g|--merge-policy auto|human|none` (`ship.merge_policy`): `human` waits for a person to merge with the new `merge-ready.mjs wait-merge` (deadline `merge.human_wait_minutes`), `none` leaves the pull request open
  - `-c|--checks none-expected` skips the checks grace period in the review wait and in esp-merge (also `esp-merge -c|--checks`)
  - `-T|--parent-run <path>` links the run to a parent run and freezes its config from the parent snapshot, with the project config over it
  - `ship.mjs base-sync` detects a moved `origin/<base>` before the pull request: the run rebases, reruns the full gates and force-pushes with lease a branch already on `origin`; a conflict stops it with `awaiting-human`
  - `-C|--project-dir <path>` ships in another repository than the current one

## 0.11.0

- **Breaking removals**:
  - `ship.pr_draft_until_reviewed`: esp-ship opens the pull request draft or ready from the start, with the new `-D|--draft` (else `pr.draft`, default `false`). A draft run stops before the merge with `awaiting-human`
  - `commit.review_fixes` and the `fixup` mode: review fixes are always normal commits
- esp-ship: `--run-dir` without context ships the plan of a run started by esp-plan; `--model`, `--parallel` and `--draft` are kept on `--resume`; an open pull request on the current branch is checked before building on it, and `ship.mjs workspace --new-branch` names a new branch instead; `-i all` adds a checkpoint before each pull request fix round; branch names follow the slug rules of esp-branch; review, CI and gate fix titles follow `commit.style` (`Fix review findings:`, `Fix CI:`, `Fix gate failures:`, or `fix(review)`, `fix(ci)`, `fix(gates)`)
- The frozen config snapshot of an esp-ship run is honored by its phase skills: `config.mjs get|show|sources|validate --run-dir <path>` reads the snapshot in place of the user and project layers, esp-plan, esp-review, esp-fix-review, esp-pr and esp-merge pass their `--run-dir` to it, and `merge-ready.mjs`, `fix-review.mjs` and `wait-for-review.mjs` read it from their own `--run-dir`
- Added `scripts/gates.mjs resolve`: the gate commands (configured `ship.gates.*`, else detected) and the checks of a scope, as `ship.mjs milestone gates` prints them, without a ship run. esp-merge (gates after a rebase) and esp-fix-review (checks of the fixed files) use it
- esp-fix-review writes its commit messages in `defaults.language`
- esp-review, esp-fix-review and esp-merge document `-i plan` as `off`
- esp-merge: `merge.delete_branch` also deletes the merged local branch (except one checked out in another worktree); new `merge.poll_seconds` (default `30`) for `merge-ready.mjs check --wait`
- esp-branch normalizes the slug, validates the name and stops when the branch already exists
- esp-commit refuses to commit on the default branch unless asked, and on a detached HEAD
- esp-pr updates an existing open pull request on the branch instead of opening a duplicate, applies the title rules of `commit.style`, and fixes the attribution URL
- esp-plan plans within `ship.budgets.orchestrated.max_milestones`, makes feature milestones verifiable, and prints `Next:` only for its own run; `plan.mjs lint --max-milestones <n>` warns on a larger plan
- esp-config: `-F|--file <path>` validates one file (replacing a file path in `--key`), `-d|--run-dir <path>` reads a run's frozen config, and the `get`/`show` report builds its layer line from `sources`

## 0.10.0

- **Breaking, standalone plugin**: esp-skills no longer depends on an external harness. Long work runs on native Claude Code features (saved workflows, background sessions, Monitor, Remote Control). Resuming a run created before 0.10.0 is not supported
- **Breaking removals**:
  - The agentic-forge workflow pack (`af-workflows/`) and its documentation
  - The harness contract: `references/contract/` (JSON Schemas and fixtures), `contract-notes.md` (replaced by `references/run-directory.md`) and `lib/contract.mjs`. `runs.mjs validate` is now `runs.mjs check <file>`, which runs the field checks the writers use
  - JSON result blocks, `steps/<NN-step>/result.json` and the exit codes `10`, `20` and `30`: skills and agents reply in short markdown (`Status:`, `Commit:`, `Summary:`, ...; see Replies in `decision-policy.md`), and esp-ship records step facts with `ship.mjs record`. `ship.mjs result` is now `ship.mjs outcome`, `fix-review.mjs result` is `fix-review.mjs outcome`, and `runs.mjs result` and `exit-code` are gone
  - The inbox, `needs_input`, `amendments.jsonl` and `events.jsonl`, with `runs.mjs send`, `messages`, `deliver`, `amend` and `event`. Questions surface in the main session, plan amendments are logged as a decision, and a user message during a run is recorded in `notes.md` as an operator line (`runs.mjs notes --append <text> --from operator`; `--milestone` is now optional)
  - `esp-ship --milestone` and `--stop-before-wait`, `ship.mjs escalate` and caller-owned runs, and `--config-snapshot` on every skill and script
  - `AF_MERGE_LOCK` and the merge lock: `merge-ready.mjs merge` still re-checks the pull request right before merging, so a base that moved ends `behind`
  - The `af-contract` and `af-level` skill metadata
- Added the `esp-ralph` skill: builds a ralph loop prompt from an esp-plan plan, a tracker document or a free-text task with `references/ralph-prompt-template.md`, asks only for what it cannot fill, writes it to the run for review, launches the loop and steers it from the same session (`ralph` config section)
- Added the `esp-ralph-loop` saved workflow and the `esp-iterator` agent: one fresh agent per iteration, a schema-validated status, and stops on complete, blocked, the iteration limit, no progress or repeated agent failures. `runs.mjs index` gains `--workflow`
- Added `scripts/codex.mjs` (`run`, `run --detach`, `wait`, `review`, `doctor`) on `codex exec` 0.128.0 or later, the `esp-codex` skill and the `esp-codex` relay agent (Haiku, `relay` role), and the `codex` config section
- `esp-review` gains `-s|--second-opinion codex` (`review.second_opinion`): a read-only Codex review whose findings the reviewer verifies, deduplicated by file and start line and tagged `Source: codex`
- Added a workflow test harness (`scripts/tests/helpers/fake-workflow.mjs`) and workflow script checks in `pnpm validate`
- Documented long native runs, Codex delegation and the allow rules for unattended runs in the README, and token costs in `docs/cost-and-tokens.md`

## 0.9.1

- **Renamed options**: `esp-ship` `-p|--plan <mode>` is now `-L|--plan-mode <mode>` (`-p` is reserved for a PR or a plan path), and `esp-fix-review` `-m|--rounds` is now `-m|--max-rounds`, matching `esp-ship` and `fix-review.max_rounds`. `esp-pr` `-w|--draft` is now `-D|--draft`, and `esp-recap` `-x|--risk` is now `-x|--run-risk`, apart from the risk report's `--min-risk`
- `esp-commit` stages only tracked changes (`git add -u`) when nothing is staged, instead of `git add .`
- `esp-fix-review` reports `--internal` without `--findings` or `--run-dir` as a usage error and runs the full gates in the commit step; its result summary says "1 CI fix"
- `esp-merge` exits the rebase loop for a fork PR, and documents that `merge.delete_branch` also deletes the checked-out local branch
- `esp-rubberduck` takes optional `[context]`, falling back to the conversation
- `esp-analyze` creates the report directory when it is missing
- Tightened the skill prompts: every reference link says when to read it, more steps end on a done-condition, `esp-config` and `esp-recap` clarify their options, and `esp-create-skill` and its template check the `esp-` prefix, the `(optional)` heading markers and the link conditions

## 0.9.0

- Added the agentic-forge workflow pack in `af-workflows/`: `esp-go` (plan, approval, one ralph-loop iteration and one verified commit per milestone, internal review on Claude or Codex, PR, harness review and checks waits, merge), `esp-go-light` (inline `esp-ship` until the PR is open, then the harness waits and merge) and `esp-epic` (an epic file for the overseer backlog). Each declares `requires: { agentic-forge: ">=0.12", contract: 1 }`. `esp-go` stops the run when a milestone halts, when the build attempts run out, or when an amendment leaves milestones unbuilt, and runs the full gates before the review (`build-check`)
- Re-synced `references/contract/v1/` with the contract agentic-forge publishes: `needs_input` gains optional `kind` (`question`, `permission`, `decision`) and `risk`, and an amendment delivered as an operator message has `plan_version: null`. `decision-policy.md` tells skills to set `kind` and `risk` on their requests
- Tightened the git, github, helper, style and authoring skill prompts with no behavior change: duplicated rules point to their single source (decision policy classes, argument conventions), `esp-pr` has two size categories instead of four identical pairs, `esp-markdown` drops the rules the formatter already fixes, and several descriptions are shorter. `AGENTS.md` matches the current repository layout
- Tightened the SDLC, review, recap, analyze and config skill prompts, the agents and the shared references with no behavior change: plan amendments are defined only in `plan-format.md`, builder reuse only in the esp-ship milestones reference, and the decision classes only in `decision-policy.md`; `esp-ship` lists only the config keys it reads itself, and `contract-notes.md` drops the outdated planned-level table

## 0.8.0

- **Migration from 0.7.0**: `esp-go`, `esp-go-light`, `esp-build` and `esp-await-review` are removed, with no aliases. Replace them in your prompts, scripts and workflows:
  - `/esp-skills:esp-go <task>` -> `/esp-skills:esp-ship <task>` (`--track orchestrated` to always plan and build milestones)
  - `/esp-skills:esp-go-light <task>` -> `/esp-skills:esp-ship --track inline <task>`
  - `/esp-skills:esp-build --run-dir <run>` -> `/esp-skills:esp-ship --run-dir <run>` with the plan in the run; `esp-build --milestone next` -> `esp-ship --milestone next --run-dir <run>`
  - `/esp-skills:esp-await-review` -> `/esp-skills:esp-fix-review --wait` (waits for the reviews and the CI checks, then fixes them); `--trigger` -> `fix-review.wait.auto_trigger`, `--timeout` stays
  - Resuming an escalated `esp-go-light` run with `esp-go --run-dir <run>` -> `esp-ship --resume --run-dir <run>`
  - Scripts: `go.mjs`, `go-light.mjs` and `build.mjs <cmd>` -> `ship.mjs` and `ship.mjs milestone <cmd>`; `ship.json` replaces `go.json` and `go-light.json`, and `state.json` keeps its layout. `pr-loop --after await` -> `--after wait`, and the wait step is `fix-review-wait`
- **Breaking config**: the `go`, `go-light`, `build` and `await-review` sections are removed, and a config file that still holds them fails validation. Move the keys:
  - `go.phases`, `go-light.phases` -> `ship.phases` (filtered per track; `await-review` is no longer a phase)
  - `go.internal_review_rounds`, `go.worktree`, `go.pr_draft_until_reviewed`, `go.halt_on` -> `ship.<same key>`
  - `go.budgets.*` -> `ship.budgets.orchestrated.*`, `go-light.budgets.max_wall_minutes` -> `ship.budgets.inline.max_wall_minutes`
  - `go-light.max_files_changed` -> `ship.inline.max_files_changed`, `go-light.escalate_to_go` -> `ship.inline.escalate`
  - `build.max_retries_per_milestone`, `build.commit_per_milestone`, `build.gates` -> `ship.<same key>`; `build.parallel` (`true`/`false`) -> `ship.parallel` (`on`/`off`, default `auto`)
  - `await-review.*` -> `fix-review.wait.*`, `go.default_reviewers` -> `fix-review.wait.default_reviewers`
- Added `esp-ship` skill: takes any task (a prompt, an issue, a plan, a task list or a design document) to a merged PR. Triage picks the plan source and the track; the inline track works in one session with one commit, the orchestrated track runs the milestone builders and verifiers from the main session; both share the PR, wait, fix-review and merge tail. An inline task that grows switches to the orchestrated track in place
- Added `ship.mjs triage`: detects the request kind, imports task lists, reuses plans, logs one decision per choice, and ends a fully checked task list `done` with no branch
- Added `--plan auto|skip|always` and `--review auto|internal|pr|both|none` (`ship.plan_mode`, `ship.review_mode`), and `ship.mjs review-gate`, which skips the internal review of a small, low-risk diff (`ship.auto.*`, `ship.review.always_paths`)
- Added `--branch` and the `workspace` command: an existing local or remote branch is reused, and a dirty working tree moves the task to a worktree (`ship.dirty_tree`)
- Added scoped gates (`ship.gates_scope`, `ship.gates.always`): builders and verifiers run the milestone's validation commands, and a `final-gates` phase runs the full gates once before the review and the push
- Added parallel milestone batches by default (`ship.parallel: auto`, `ship.max_parallel`), `plan.mjs batches`, and lint warnings for independent milestones that share files
- Added builder reuse (`ship.mjs milestone reuse` and `milestone agent`, `ship.reuse.*`): a builder continues with a related milestone while its estimated context allows
- Added run notes (`runs.mjs notes`): builders read and append short facts in `<run-dir>/notes.md`
- `esp-plan` gains `--import <path>` (task list or design document to plan, no exploration); `plan.mjs` gains `import`, `synthesize` and `tasks`
- `esp-fix-review` gains `--wait` and `--timeout`: `wait-for-review.mjs --checks` waits for the reviews and the CI checks of the head commit (`fix-review.wait.checks_grace_seconds`), and the CI fixes use the checks the wait reported. `merge-ready.mjs` and `fix-review.mjs` share `lib/checks.mjs`
- `esp-recap` reports esp-ship runs with their track (`esp-ship, inline`), and still reads `esp-go`, `esp-go-light` and `await-review` runs under their recorded names

## 0.7.0

- **Migration from 0.6.0**: three skills are renamed. Replace `/esp-skills:esp-sdlc-plan` with `/esp-skills:esp-plan`, `/esp-skills:esp-code-review` with `/esp-skills:esp-review`, and `/esp-skills:esp-fix-pr` with `/esp-skills:esp-fix-review` in your prompts, scripts and workflows. Plans now live in a run directory (`~/.esp-skills/runs/`) instead of `specs/`, reviews use the finding format, and fix commits are `fix(review): ...`; see the **Breaking** entries below
- Added `esp-config` skill to initialize, show, get, set, unset, and validate configuration
- Added layered configuration (defaults, `~/.esp-skills/config.json`, `<repo>/.esp-skills/config.json`, `--config-snapshot`) resolved by `scripts/config.mjs`, with `references/config.schema.json` and `references/config-defaults.json`
- `esp-branch`, `esp-commit`, `esp-pr`, and `esp-analyze` read their settings from configuration; defaults keep the 0.6.0 behavior
- Added harness contract v1 (`references/contract/v1/`), a copy of the schemas agentic-forge publishes: JSON Schemas with valid and invalid fixtures for `run.json`, result blocks, `needs_input`, inbox messages, amendments, events, decisions, and `summary.md` frontmatter, plus `references/contract-notes.md`
- Added `scripts/runs.mjs` to create, update, validate, and index run directories, append decisions and events, write step result blocks, and manage operator messages and plan amendments; `runs.root` is now an active config key
- Added agents `esp-builder` (one milestone or review-fix set as one commit), `esp-reviewer` (read-only find and verify review), and `esp-verifier` (independent gate and acceptance check), each returning a contract result block
- Added shared references `decision-policy.md`, `summary-template.md`, and `model-selection.md`
- **Breaking**: renamed `esp-sdlc-plan` to `esp-plan` (`/esp-skills:esp-sdlc-plan` -> `/esp-skills:esp-plan`). Plans now use plan format 1 (`references/plan-format.md`), are written to a run directory instead of `specs/`, and are never committed; the `[--git]`, `[explore-count]` and `[path]` arguments are removed (use `plan.explore_agents` in the config)
- `esp-plan` gains `--type`, `--interactive`, `--run-dir`, `--config-snapshot` and `--amend` (writes `plan.v<N>.md`, keeps completed milestones, logs `amendments.jsonl` and `decisions.jsonl`), runs plan-lint, and ends with a contract result block
- Added `scripts/plan.mjs` to parse plans into JSON, lint them, and diff plan versions; `plan`, `defaults.interactive` and `defaults.models` are now active config keys
- Added `esp-build` skill: builds a plan with one `esp-builder` commit per milestone, verified by `esp-verifier`, with retries that amend the commit, `--milestone next` single-milestone mode, `--resume`, and `--parallel` worktrees for disjoint milestones
- Added `scripts/build.mjs` to manage `state.json` (milestone status, attempts, commits, frozen config), pick the next milestone, resolve builder and verifier models, and detect gate commands; `build` and `worktrees.root` are now active config keys
- **Breaking**: renamed `esp-code-review` to `esp-review` (`/esp-skills:esp-code-review` -> `/esp-skills:esp-review`). The output is now the `esp-reviewer` finding format (`#### F<n> - <severity> - <dimension> - <class>`) followed by a contract result block, instead of the `## Code review` emoji list
- `esp-review` reviews in a fresh-context `esp-reviewer` across configurable dimensions (correctness, security, plan conformance, tests, conventions, simplification, performance) with a find and a verify pass, classifies findings as A, B-Decide or B-Scope, and gains `--focus`, `--plan`, `--interactive`, `--run-dir` and `--config-snapshot`; untracked files and PR URLs are now reviewed too
- Added `scripts/review.mjs` to resolve review targets into diff files and parse reviews into findings (`review-<N>.json`) and a result block; `review` is now an active config key
- Added `esp-await-review` skill: waits in the background for bot reviewers (Claude, Codex, or any login) to review the head commit of a PR, with timeout, backoff and optional trigger comments, and ends with a contract result block
- Added `scripts/wait-for-review.mjs`, the token-free wait loop behind it (`--once` for a single check); `await-review` and `go.default_reviewers` are now active config keys
- **Breaking**: renamed `esp-fix-pr` to `esp-fix-review` (`/esp-skills:esp-fix-pr 42` -> `/esp-skills:esp-fix-review 42`). The PR argument is now optional (default: the PR of the current branch), fixes are committed as `fix(review): ...` and `fix(ci): ...` commits, and the output ends with a contract result block
- `esp-fix-review` classifies every comment with the decision policy, replies to rejected and deferred comments, filters by `--reviewers`, runs up to `--rounds` rounds with a re-review wait between them, never reprocesses a handled comment, logs every resolution in `decisions.jsonl`, returns deferred items as `discovered_items`, and gains `--internal` (apply `esp-review` findings without a PR), `--interactive`, `--run-dir` and `--config-snapshot`
- Added `scripts/fix-review.mjs` to fetch and filter review items, track rounds and handled IDs, record resolutions, post replies and resolve threads, and build the result block; `fix-review` and `commit.review_fixes` are now active config keys
- Added `esp-merge` skill: merges a PR only when `scripts/merge-ready.mjs` reports every condition met (no halt, checks green, threads resolved, not a draft, no changes requested, up to date with the base, branch protection satisfied), rebases and re-checks a branch that is behind, waits for pending checks in the background, never bypasses branch protection, and logs the method and reason as a decision
- Added `scripts/merge-ready.mjs` to check merge conditions, resolve the merge method from repository settings, rulesets and merge queues, and merge under the `AF_MERGE_LOCK` lock when a harness sets it; `merge` and `worktrees.cleanup` are now active config keys
- Added `esp-go-light` skill: takes a small task from request to merged PR in one session (context, branch, implement, gates, one commit, PR, bot review wait, review fixes, refreshed PR body, merge, summary), with no subagents and no plan file. It escalates to `esp-go` (`status: escalate`, exit 30) beyond `go-light.max_files_changed`, on a design decision, or after two gate failures, saving the work as a patch and a stash; `--stop-before-wait` ends once the PR is open
- Added `scripts/go-light.mjs` (phase state, file and gate limits, wall time budget, escalation hand-off, PR body, result block) and `scripts/lib/pr-body.mjs` (PR body from run artifacts); `go-light`, `go.halt_on`, `pr.body_from_run` and `pr.body_sections` are now active config keys
- Added `esp-go` skill: takes a feature from request to merged PR (plan, approve, branch, build one commit per milestone, internal review and fix rounds bounded by `go.internal_review_rounds`, PR, bot review wait, PR fix rounds, refreshed PR body, merge, summary). Each phase runs in its own subagent with its role model, and the orchestrator keeps only result blocks; `--resume` continues an interrupted run, `--worktree` builds in a task worktree, and runs escalated by `esp-go-light` are picked up in place
- Added `scripts/go.mjs` (phase dispatch, internal review and PR round loops, budgets, task worktree, escalation pickup, PR body, result block); every `go` key is now active
- `esp-pr` gains `--run-dir`: with `pr.body_from_run`, the body is built from the run artifacts (`runs.mjs pr-body`) and the PR URL is recorded in `run.json`
- `esp-fix-review` in internal mode keeps one state file per review round (`fix-review-<N>.json`) under a run directory, apart from the PR rounds
- Added `esp-recap` skill: recaps runs from every root in `recap.roots` (filters `--since`, `--until`, `--last`, `--repo`, `--status`, `--risk`), reports high-risk decisions, critical findings and stopped runs (`--risks`), and answers questions with sources in the order decisions, summaries, git log and blame, PR descriptions and comments; above `recap.fan_out_threshold` runs it digests them in parallel subagents
- Added `scripts/recap.mjs` (`collect`, `show`, `risks`, `sources`); `recap` is now an active config key
- **Breaking**: every skill takes arguments as named options with a short and a long name (`-t|--type <type>`), and flags gain short names; only trailing free text stays positional. For example `/esp-skills:esp-branch my-feature fix 12` -> `/esp-skills:esp-branch --slug my-feature --type fix --issue 12`, `/esp-skills:esp-fix-review 42` -> `/esp-skills:esp-fix-review --pr 42`, `/esp-skills:esp-analyze security` -> `/esp-skills:esp-analyze --type security`. `esp-create-skill` and the skill template define the convention, reserved short letters, and the plugin-wide letters (`-d` run dir, `-c` config snapshot, `-i` interactive, `-r` reviewers, `-p` PR or plan, `-u` resume)
- Skill prompts reviewed for clarity: tighter descriptions, sharper completion criteria, fewer restatements

## 0.6.0

- Initial release of the `esp-skills` plugin, consolidating the code-review, git, github, helpers, interactive-sdlc, skill-builder, and style plugins
- **Breaking**: skill namespaces changed from `<plugin>:<skill>` to `esp-skills:esp-<skill>` (e.g., `/git:git-commit` -> `/esp-skills:esp-commit`); uninstall the old plugins and install `esp-skills@esp`
- **Breaking**: every skill is now prefixed with `esp-`; the git skills drop their `git-` prefix (`git-branch` -> `esp-branch`, `git-commit` -> `esp-commit`, `git-pr` -> `esp-pr`)
- **Removed**: `add-task` and `bump-version` skills (tasks and versioning plugins)
- Skills are grouped in category subfolders (`git`, `github`, `review`, `sdlc`, `helpers`, `style`, `authoring`) and registered explicitly in `.claude-plugin/plugin.json`
- Included skills: esp-analyze, esp-branch, esp-code-review, esp-commit, esp-create-skill, esp-fix-pr, esp-markdown, esp-pr, esp-qna, esp-rubberduck, esp-sdlc-plan
