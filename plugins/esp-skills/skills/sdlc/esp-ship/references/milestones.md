# Milestone Loop

The `build` phase of the orchestrated track. `ship.mjs next` returns `phase: build` with `milestone_loop: true`, `plan_path` and `build_resume`. This session runs the loop itself: for each milestone it delegates to a builder subagent briefed with [esp-builder.md](../../../../agents/esp-builder.md), which implements it and commits, then to a verifier subagent briefed with [esp-verifier.md](../../../../agents/esp-verifier.md), which re-runs the gates and checks the acceptance criteria independently. A failed verification retries the builder, which amends the milestone commit. Exhausted retries halt the build. Every command below is `node "../../../../scripts/ship.mjs" milestone <cmd> --run-dir <run-dir>`.

## Setup

1. `phase build --status started`.
2. `milestone init --base <git rev-parse HEAD>` (in the working directory `cwd` from `next`). It creates `state.json` from the plan, or syncs it with an amended plan and keeps the done milestones. It is safe to repeat, so a resume runs it too. Its `parallel` output (`mode`, `enabled`, `reason`, `max_parallel`, `worktrees_root`, `batches`) says whether `next` returns parallel batches (`ship.parallel`, see the `-l` argument). Log it once as a low-risk `policy` decision (`Build in parallel batches` or `Build one milestone at a time`, with the reason). When the harness cannot run subagents in parallel, log `Build one milestone at a time` with that reason, even with `enabled: true`: its batches then run one milestone after another (see Parallel Batches).
3. Parse the plan once with `node "../../../../scripts/plan.mjs" parse <plan_path>` and keep the milestone blocks.
4. `milestone gates --project-dir <cwd>` once for the full gates, then `milestone gates --milestone <id> --project-dir <cwd>` for each milestone: its `commands` are the scoped checks of its builder and verifier. With `scope: ci`, they run none but the heavy tests the plan names (see CI Scope in gates.md).

## Loop

Run `milestone next` and act on `action`. It returns batches when `milestone init` resolved them on, or when the run was started with `--parallel` (recorded in `ship.json`):

- **`done`**: every milestone is done. Go to Wrap Up
- **`halt`** or **`blocked`**: follow Halting
- **`run`** or **`retry`** with a `batch` of two or more: follow Parallel Batches, then loop
- **`run`** or **`retry`**: build `milestone` with the steps below, then loop

For one milestone:

1. **Operator notes**: record each user message received since the last milestone (see User Messages in SKILL.md). The builder reads it from `notes.md`.
2. **Start**: `milestone start <id> --base <git rev-parse HEAD>` (a retry keeps and prints the base of the first attempt). It first removes the untracked `zz-*` probe files an interrupted builder left (`removed_probes`, logged as a decision), and lists the other untracked files (`untracked`): on a retry, they are the interrupted attempt's uncommitted work, which the builder continues from. Then `milestone models <id>` (it applies the `--model` recorded in `ship.json`). Record the models with `runs.mjs update --model builder=<model>[:<effort>] --model verifier=<model>`.
   - In Claude Code, a model that is not an alias follows the Rules of [model-selection.md](../../../../references/model-selection.md): spawn that role with no model, record `<role>=inherit`, and log the low-risk `policy` decision.
3. **Build**: `milestone reuse <id>` decides whether the last builder continues (see Builder Reuse). On `reuse`, continue that builder. On `fresh`, spawn a new one (see Spawning). Then wait for its reply. After it, never at the spawn, when the harness returned an agent ID for the subagent, record the builder with `milestone agent <id> --agent-id <agent-id> --tokens <tokens>`, the tokens as the subagent result reports them (leave `--tokens` out when it reports none). It records the builder's context growth and token use from its transcript when one exists, so it refuses a builder whose `build-<id>` step is not recorded for this attempt: when the builder replied without recording it, record the facts of its reply first (`ship.mjs record build-<id>`). Without an agent ID, skip this record: the next `reuse` returns `fresh`. A continued builder does not reread `notes.md`: pass it the operator lines recorded in step 1.
4. **Builder outcome**: read the `Status:` line of its reply. `halted` or `needs-decision` follows Halting. `failed` with no commit runs `milestone finish <id> --status failed --reason <first blocker>`, then loop. `partial` (its context limit, see Builder Context Limit) runs `milestone finish <id> --status partial [--commit <commit>] --reason "<what is left>"`, with no verifier, then loop.
5. **Verify**: spawn the verifier with the builder's commit.
6. **Finish**: pass `--verifier-agent-id <agent-id>` to `milestone finish` when the harness returned one, so the verifier's usage is recorded. Verifier `Status: done` runs `milestone finish <id> --status done --commit <commit>`. Otherwise `milestone finish <id> --status failed --commit <commit> --reason <first blocker> --failures '<the Blockers lines as a JSON list of strings>'`: `milestone next` returns them as `failures` on the `retry`. In `all` mode, show the verifier's summary before continuing.
7. **Carried failures**: `milestone finish` and `milestone next` return the open `carried_failures` (see Carried Failures). After a verified milestone, run the command of each one, with its output capped (`| tail -n 40`). With `scope: ci`, run it only when the milestone touched its cause. One that passes runs `milestone carry --clear <C<n>>`.

An attempt killed while `in-progress` (a session limit, a reboot, a closed terminal) comes back from `next` as a `retry` with `interrupted: true` and the same `attempt`: `milestone start` begins it again without using one of the milestone's attempts, at most three times per milestone. It counts as used when its builder had reported anything but `done`. Its `progress` lists the progress lines the interrupted builder recorded, one per task: pass them to the retry's builder, so it resumes after the last task done instead of rediscovering the work.

## Builder Context Limit

Off by default: `ship.builder.limit_tokens` is `null`, and the automatic compaction of the harness handles a long context. With a limit, in Claude Code, a builder that finishes a task past it commits what passes and replies `partial`. `milestone next` then returns a `retry` with `partial: true`, the same `attempt`, the commit to `amend` and the `progress` lines, and `milestone reuse` returns `fresh`: a new builder amends the commit and finishes the milestone, still as one commit, which the verifier checks whole. A hand-over uses none of the milestone's attempts, up to five per milestone.

## Carried Failures

A check that fails outside a milestone's scoped gates (for example a simulation test the change broke while only the unit tests ran) would otherwise ride unnoticed until the final gates. It is carried instead: the builder reports it as a discovered item of type `failing-check` with its `command` (`milestone finish` carries it from the `build-<id>` step), and this session adds one it sees itself, or one a verifier names, with `milestone carry --command <cmd> --reason <text> --milestone <id>`. Every later builder gets the open ones in its spawn prompt and fixes one its milestone touches.

The failures still open when the run ends go to the next run of the repository: `ship.mjs outcome` writes them to `open-failures.json` in the repository's directory under `~/.esp-skills`, and `milestone init` imports them (`imported_failures`, `from: run <id>`). Before the first milestone, run the command of each imported one (with `scope: ci`, only when it is not heavy): one that passes was fixed meanwhile, so `milestone carry --clear` it, which also removes it from that file. The others are carried like any other. When no milestone touches the cause of one that rode through several runs (`runs` in the file), raise it as a discovered item of this run, so somebody plans its fix. The final gates still run the full suite before the push (or CI does, with `ship.gates_scope: ci`).

## Spawning

Verifiers are always fresh. Delegate each one to a subagent with a fresh context window, briefed with its agent file and the inputs below, with the `model` and `effort` from `milestone models <id>` (they override the agent frontmatter). A subagent runs in the background: wait for its completion notice, then read its reply. Keep each prompt self-contained, and keep only each reply (see Replies in the decision policy). A subagent whose reply has no `Status:` line is a failed attempt with reason `no status line`.

In Claude Code, the builder is the `esp-skills:esp-builder` agent type and the verifier the `esp-skills:esp-verifier` agent type, spawned with the Agent tool, which returns the `agentId` and the token count that `milestone agent` records.

Without subagents, follow the agent file in this session for each role, one after another: the builder steps, then the verifier steps as a separate pass that re-runs every gate on the commit instead of trusting the builder's results. The loop, the retries and the records stay the same.

- **Builder** ([esp-builder.md](../../../../agents/esp-builder.md)): the plugin root (`<plugin-root>`, see Phase Subagents in SKILL.md), the milestone block from `plan.mjs parse` (ID, title, goal, tasks, files, acceptance criteria, validation), the plan path (`plan_path` from `next`: the builder reads its Overview, its context sections and the `source` document it names), `--run-dir <run-dir>`, step `build-<id>`, the scoped gate commands of the milestone (`commands` from `milestone gates --milestone <id>`), the working directory, the open `carried_failures` and the `untracked` files from `milestone start`. On a retry, add the commit to amend (`next.amend`), the verifier failures (`failures` and `last_failure` from `milestone next`) and the `progress` lines of the earlier builders
- **Verifier** ([esp-verifier.md](../../../../agents/esp-verifier.md)): the plugin root, the milestone ID, the acceptance criteria and the validation commands, the expected commit (the `Commit:` line of the builder's reply), the base (from `milestone start`), the expected commit count (`expected_commits` from `milestone start` for one that landed through a conflict, else `1`), and the gate commands (the scoped commands of the milestone, or the fallback commands the builder named in its `Summary:`)

The builder also records its reply as step `build-<id>` in `ship.json` (`ship.mjs record`), and a retry replaces that record. The verifier records nothing: this session reads its reply.

## Builder Reuse

A builder that just built a related milestone already knows the code, so it continues with the next one instead of a fresh builder rediscovering it. `milestone reuse <id>` decides it deterministically and logs a `policy` decision. Pass `--agent-id <id>` with the agent ID of the last builder this session spawned or continued. Omit it when this session holds none, for example after a resume. `models`, `reuse` and `agent` read the `--model` recorded in `ship.json`, so the builder model they compare is always the same. It returns `decision: reuse` with the `agent_id` to continue only when the milestone is related to the builder's work (a retry, a dependency or shared files), its builder model and effort equal the builder's (a continued agent keeps its own), and the builder's token budget has room: its context plus the milestone's cost stays within `ship.reuse.limit_tokens` (`300000`). The cost is `ship.reuse.cost.<complexity>` (`90000`, `170000`, `250000`), raised to the median growth this run measured for that complexity when the real milestones cost more (`cost_source: run`). The builder's context is measured when its transcript exists (`used_source: transcript`), else it is the usage recorded with `milestone agent --tokens` (`reported`) plus the complexity cost of each later run (`estimate`).

In Claude Code, the transcript is the subagent's `agent-<id>.jsonl` under `projects/` of `CLAUDE_CONFIG_DIR` (default `~/.claude`), and the usage of its last model call is the context. A parallel batch, a builder that ran in a worktree, and a missing or different agent ID always start fresh. Continuing a builder is an enhancement: in a harness that cannot continue a subagent, or without subagents, pass no agent ID, and every builder starts fresh with the same inputs.

To continue a builder, send the agent `agent_id` the input a fresh builder would get: the milestone block, its step, its scoped gate commands and its messages. On a retry, send the commit to amend and the verifier failures. Wait for its completion notice. Then read its facts from the `build-<id>` step in `ship.json` (`ship.mjs show`; its `at` is later than the send), because its reply may not come back as a report. When the send fails or no new record appears, the agent is lost: spawn a fresh builder and record that one. Fresh builders get what earlier builders learned from the run notes (`notes.md`), which they read themselves.

In Claude Code, send it with SendMessage to `agent_id`: the continued builder runs in the background, so wait for its task notification.

## Parallel Batches

`next` returns a `batch` of at most `ship.max_parallel` (default `3`) runnable milestones whose `files` do not overlap. A milestone without files, or whose files cover the whole repository, never runs in a batch.

Batches need parallel subagents and worktrees. When the harness lacks either, build only `milestone` (the first of the batch) in the main tree with the steps for one milestone (see Loop), then run `milestone next` again: it recomputes the batch, so the batch's milestones run one after another in plan order. There are no task branches and no combined gates, since each milestone is built and verified on top of the one before it. Builders of a batch start fresh, and the retries, the halts, the final gates and `state.json` stay the same, so a resume picks up where the build stopped.

Otherwise each milestone of the batch is built on its own branch, `<branch>-<id>`, in its own worktree, and lands on the branch of the run with no pull request. The scripts create, land and remove these branches: never do it with git commands. For a batch:

1. **Worktrees**: `milestone worktree <id>` for each milestone, one after another. It creates the branch from the HEAD of the run's branch and its worktree, sets it up like the task worktree (allow for `worktrees.setup.timeout_minutes`, see workspace.md), and prints `path` and `base`. When it exits 1, leave that milestone out of the batch: `milestone worktree <id> --discard`, then build it alone in the main tree after the batch. The other milestones go on.
2. **Build and verify**: `milestone start <id> --base <base>` for each one, then spawn every builder at once, in parallel, each told to work in its `path`. When a builder returns, record it, if it has an agent ID, with `milestone agent <id> --agent-id <agent-id> --worktree`: a batch builder is never continued. Spawn each verifier in the same worktree as soon as its builder replies `done` with a commit. When a builder replies `partial`, run `milestone finish <id> --status partial --commit <commit> --reason "<what is left>"`, then `milestone start <id>`, and spawn a fresh builder in the same worktree with that commit to amend and the `progress` of the milestone in `state.json`.

   In Claude Code, spawn the builders with several Agent calls in one message.

3. **Integrate**: as soon as a verifier passes, without waiting for the rest of the batch, land that milestone: `milestone integrate <id> --verifier-agent-id <agent-id>` (leave the option out without an agent ID). Land one at a time. Act on `action`:
   - **`landed`**: the milestone is done, and its branch and worktree are gone. `left` names one that could not be removed: the cleanup tries again
   - **`fix`**: it conflicts with a milestone that landed before it. Go to Task Conflict, and land nothing else until it is over
4. **Unverified**: a milestone whose verifier failed is finished as `failed` as usual, with its `--commit`. Its worktree stays, for its retry.
5. **Combined gates**: when the batch is over and two or more milestones landed, run `milestone gates --files <files of the landed milestones>` once in the main tree and run its `commands` (none with `scope: ci`). If one fails, halt the build with a Halt decision (`gates-exhausted`): the combination broke what each milestone passed alone. The full gates still run once in the `final-gates` phase.

### Task Conflict

`integrate` undid the merge, so the branch of the run is clean. One builder brings the two changes together:

1. Delegate to one builder subagent with a fresh context window, briefed with [esp-builder.md](../../../../agents/esp-builder.md) as the `fixer` role (`model` and `effort` from the output), with the usual inputs of the milestone, the step `step`, the working directory `cwd`, and this work item: run `command`, resolve the conflict in `files` so that this milestone and the ones already landed keep working (read their commits), run the scoped gates, and commit with the title `commit_title` (a cherry-pick keeps its own message: `git cherry-pick --continue`). A merge or cherry-pick already in progress in the tree is its own to finish.
2. On `Status: done`, run `milestone integrate <id>` again. It returns `verify` with the `commit` and its `base`, or `fix` again when the work is not finished.
3. **`verify`**: spawn a fresh verifier in `cwd` with the acceptance criteria and the scoped gates of the milestone, that commit, that base and `expected_commits` as the expected commit count. Then `milestone finish <id>` as in Loop, with `--commit <commit>`. The milestone is now a commit of the run's branch, so a retry amends it in the main tree.
4. On any other builder status, abort what is in progress in `cwd` (`git merge --abort` or `git cherry-pick --abort`), then `milestone finish <id> --status failed --reason "conflict with <ids>: <why the builder stopped>"`: `next` returns it as a `retry`.

### Retry in a Worktree

A `retry` whose output has a `worktree` belongs to a batch that was interrupted, or whose verifier failed it. It continues there, with its work:

- **`stage: building`**: run `milestone worktree <id>` (it checks the setup and prints `action: use`), then the steps of Loop for one milestone with `path` as the working directory, a fresh builder recorded with `milestone agent --worktree` (it is never continued), and `milestone integrate <id>` in place of `milestone finish --status done`
- **`stage: conflict`**: its own work is verified and only the merge is left. Run `milestone start <id>`, then `milestone integrate <id>`, and act on its `action`
- To build it alone in the main tree instead, for example when the worktree is broken: `milestone worktree <id> --discard` drops the branch and its commits. Then run `milestone next` again

## Halting

Halt the build (log a Halt decision with `phase: build` and the milestone ID in `refs`, then stop the loop) when:

- `next` returns `halt`: retries are exhausted. First run `milestone finish <id> --status halted --reason <reason>` when the milestone is still `failed`
- A builder returns `halted`: finish the milestone as `halted`. A builder returns `needs-decision` with a `Question:` line: finish the milestone as `failed` with the question as `--reason`, so `--resume` retries it with the answer, and ask it in the main session (see the decision policy)
- `next` returns `blocked`: the plan has a dependency that cannot be satisfied

In `all` mode, ask before halting on exhausted retries: grant one more attempt, or stop. Halt either way (below); on a grant, run `ship.mjs init --resume --run-dir <run-dir>` and continue the loop: the resume gives the halted milestone one more attempt with its last failures and logs the grant.

Then `ship.mjs halt --key gates-exhausted --reason <reason>` for exhausted retries or a broken combination, or `ship.mjs stop --status awaiting-human|halted --reason <reason>` for a builder that stopped.

## Wrap Up

1. **Squash** (only when `ship.commit_per_milestone` is `false` and every milestone is done): `git reset --soft <state.base>` and one commit titled with the plan title, listing the milestones in the body. Log it as a low-risk decision.
2. `phase build --status done`, then back to the loop of SKILL.md.
