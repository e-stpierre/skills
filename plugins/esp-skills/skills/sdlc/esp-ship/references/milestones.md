# Milestone Loop

The `build` phase of the orchestrated track. `ship.mjs next` returns `phase: build` with `milestone_loop: true`, `plan_path` and `build_resume`. This session runs the loop itself: for each milestone it delegates to a builder subagent briefed with [esp-builder.md](../../../../agents/esp-builder.md), which implements it and commits, then to a verifier subagent briefed with [esp-verifier.md](../../../../agents/esp-verifier.md), which re-runs the gates and checks the acceptance criteria independently. A failed verification retries the builder, which amends the milestone commit. Exhausted retries halt the build. Every command below is `node "../../../../scripts/ship.mjs" milestone <cmd> --run-dir <run-dir>`.

## Setup

1. `phase build --status started`.
2. `milestone init --base <git rev-parse HEAD>` (in the working directory `cwd` from `next`). It creates `state.json` from the plan, or syncs it with an amended plan and keeps the done milestones. It is safe to repeat, so a resume runs it too. Its `parallel` output (`mode`, `enabled`, `reason`, `max_parallel`, `worktrees_root`, `batches`) says whether `next` returns parallel batches (`ship.parallel`, see the `-l` argument). Log it once as a low-risk `policy` decision (`Build in parallel batches` or `Build one milestone at a time`, with the reason). When the harness cannot run subagents in parallel, log `Build one milestone at a time` with that reason, even with `enabled: true`: its batches then run one milestone after another (see [parallel.md](./parallel.md)).
3. Parse the plan once with `node "../../../../scripts/plan.mjs" parse <plan_path>` and keep the milestone blocks.
4. `milestone gates --project-dir <cwd>` once for the full gates, then `milestone gates --milestone <id> --project-dir <cwd>` for each milestone: its `commands` are the scoped checks of its builder and verifier. With `scope: ci`, they run none but the heavy tests the plan names (see CI Scope in gates.md).

## Loop

Run `milestone next` and act on `action`. It returns batches when `milestone init` resolved them on, or when the run was started with `--parallel` (recorded in `ship.json`):

- **`done`**: every milestone is done. Go to Wrap Up
- **`halt`** or **`blocked`**: follow Halting
- **`run`** or **`retry`** with a `batch` of two or more, or a `worktree`: follow [parallel.md](./parallel.md), then loop
- **`run`** or **`retry`**: build `milestone` with the steps below, then loop

For one milestone:

1. **Operator notes**: record each user message received since the last milestone (see User Messages in SKILL.md). The builder reads it from `notes.md`.
2. **Start**: `milestone start <id> --base <git rev-parse HEAD>` (a retry keeps and prints the base of the first attempt). It first removes the untracked `zz-*` probe files an interrupted builder left (`removed_probes`, logged as a decision), and lists the other untracked files (`untracked`): on a retry, they are the interrupted attempt's uncommitted work, which the builder continues from. Then `milestone models <id>` (it applies the `--model` recorded in `ship.json`). Record the models with `runs.mjs update --model builder=<model>[:<effort>] --model verifier=<model>`.
   - In Claude Code, a model that is not an alias follows the Rules of [model-selection.md](../../../../references/model-selection.md): spawn that role with no model, record `<role>=inherit`, and log the low-risk `policy` decision.
3. **Build**: `milestone reuse <id>` decides whether the last builder continues (see Builder Reuse). On `reuse`, continue that builder. On `fresh`, spawn a new one (see Spawning). Then wait for its reply. After it, never at the spawn, when the harness returned an agent ID for the subagent, record the builder with `milestone agent <id> --agent-id <agent-id> --tokens <tokens>`, the tokens as the subagent result reports them (leave `--tokens` out when it reports none). It records the builder's context growth and token use from its transcript when one exists, so it refuses a builder whose `build-<id>` step is not recorded for this attempt: when the builder replied without recording it, record the facts of its reply first (`ship.mjs record build-<id>`). Without an agent ID, skip this record: the next `reuse` returns `fresh`. A continued builder does not reread `notes.md`: pass it the operator lines recorded in step 1.
4. **Builder outcome**: read the `Status:` line of its reply. `halted` or `needs-decision` follows Halting. `failed` with no commit runs `milestone finish <id> --status failed --reason <first blocker>`, then loop. `partial` (its context limit, see Builder Context Limit) runs `milestone finish <id> --status partial [--commit <commit>] --reason "<what is left>"`, with no verifier, then loop.
5. **Verify**: spawn the verifier with the builder's commit. When a retry could not amend because commits of others sit on top, the milestone has two commits: say so as the expected count, and list both.
6. **Finish**: pass `--verifier-agent-id <agent-id>` to `milestone finish` when the harness returned one, so the verifier's usage is recorded. Verifier `Status: done` runs `milestone finish <id> --status done --commit <commit>`. Otherwise `milestone finish <id> --status failed --commit <commit> --reason <first blocker> --failures '<the Blockers lines as a JSON list of strings>'`: `milestone next` returns them as `failures` on the `retry`. In `all` mode, show the verifier's summary before continuing.
7. **Carried failures**: `milestone finish` and `milestone next` return the open `carried_failures` (see Carried Failures). After a verified milestone, run the command of each one, with its output capped (`| tail -n 40`). With `scope: ci`, run it only when the milestone touched its cause. One that passes runs `milestone carry --clear <C<n>>`.

An attempt killed while `in-progress` (a session limit, a reboot, a closed terminal) comes back from `next` as a `retry` with `interrupted: true` and the same `attempt`: `milestone start` begins it again without using one of the milestone's attempts, at most three times per milestone. It counts as used when its builder had reported anything but `done`. Its `progress` lists the progress lines the interrupted builder recorded, one per task: pass them to the retry's builder, so it resumes after the last task done instead of rediscovering the work.

## Builder Context Limit

Off by default: `ship.builder.limit_tokens` is `null`, and the automatic compaction of the harness handles a long context. With a limit, in Claude Code, a builder that finishes a task past it commits what passes and replies `partial`. `milestone next` then returns a `retry` with `partial: true`, the same `attempt`, the commit to `amend` and the `progress` lines, and `milestone reuse` returns `fresh`: a new builder amends the commit and finishes the milestone, still as one commit, which the verifier checks whole. A hand-over uses none of the milestone's attempts, up to five per milestone.

## Carried Failures

A check that fails outside a milestone's scoped gates is carried to the later ones, so it does not ride unnoticed until the final gates. The builder reports it as a discovered item of type `failing-check` with its `command` (`milestone finish` carries it from the `build-<id>` step), and this session adds one it sees itself, or one a verifier names, with `milestone carry --command <cmd> --reason <text> --milestone <id>`. Every later builder gets the open ones in its spawn prompt and fixes one its milestone touches.

The failures still open when the run ends go to the next run of the repository: `ship.mjs outcome` writes them to `open-failures.json` in the repository's directory under `~/.esp-skills`, and `milestone init` imports them (`imported_failures`, `from: run <id>`). Before the first milestone, run the command of each imported one (with `scope: ci`, only when it is not heavy): one that passes was fixed meanwhile, so `milestone carry --clear` it, which also removes it from that file. The others are carried like any other. When no milestone touches the cause of one that rode through several runs (`runs` in the file), raise it as a discovered item of this run, so somebody plans its fix. The final gates still run the full suite before the push (or CI does, with `ship.gates_scope: ci`).

## Spawning

Verifiers are always fresh. Delegate each one to a subagent with a fresh context window, briefed with its agent file and the inputs below, with the `model` and `effort` from `milestone models <id>` (they override the agent frontmatter). A subagent runs in the background: wait for its completion notice, then read its reply. Keep each prompt self-contained, and keep only each reply (see Replies in the decision policy). A subagent whose reply has no `Status:` line is a failed attempt with reason `no status line`.

In Claude Code, the builder is the `esp-skills:esp-builder` agent type and the verifier the `esp-skills:esp-verifier` agent type, spawned with the Agent tool, which returns the `agentId` and the token count that `milestone agent` records.

Without subagents, follow the agent file in this session for each role, one after another: the builder steps, then the verifier steps as a separate pass that re-runs every gate on the commit instead of trusting the builder's results. The loop, the retries and the records stay the same.

- **Builder** ([esp-builder.md](../../../../agents/esp-builder.md)): the plugin root (`<plugin-root>`, see Phase Subagents in SKILL.md), the milestone block from `plan.mjs parse` (ID, title, goal, tasks, files, acceptance criteria, validation), the plan path (`plan_path` from `next`: the builder reads its Overview, its context sections and the `source` document it names), `--run-dir <run-dir>`, step `build-<id>`, the scoped gate commands of the milestone (`commands` from `milestone gates --milestone <id>`), the working directory, the open `carried_failures` and the `untracked` files from `milestone start`. On a retry, add the commit to amend (`next.amend`), the verifier failures (`failures` and `last_failure` from `milestone next`) and the `progress` lines of the earlier builders
- **Verifier** ([esp-verifier.md](../../../../agents/esp-verifier.md)): the plugin root, the milestone ID, the acceptance criteria and the validation commands, the expected commit (the `Commit:` line of the builder's reply), the base (from `milestone start`), the expected commit count (`expected_commits` from `milestone start` for one that landed through a conflict, else `1`), and the gate commands (the scoped commands of the milestone, or the fallback commands the builder named in its `Summary:`)

The builder also records its reply as step `build-<id>` in `ship.json` (`ship.mjs record`), and a retry replaces that record. The verifier records nothing: this session reads its reply.

## Builder Reuse

A builder that just built a related milestone already knows the code, so it continues with the next one. `milestone reuse <id>` decides it and logs a `policy` decision. Pass `--agent-id <id>` with the agent ID of the last builder this session spawned or continued, and omit it when this session holds none, for example after a resume, or when the harness cannot continue a subagent: every builder then starts fresh. It returns `decision: reuse` with the `agent_id` only when the milestone is related to the builder's work (a retry, a dependency or shared files), needs the same model and effort, and fits: the builder's context plus the cost of the milestone (`ship.reuse.cost.<complexity>`, or what this run measured) stays within `ship.reuse.limit_tokens` (`300000`). A parallel batch and a builder that ran in a worktree always start fresh.

To continue a builder, send the agent `agent_id` the input a fresh builder would get: the milestone block, its step, its scoped gate commands and its messages. On a retry, send the commit to amend and the verifier failures. Wait for its completion notice. Then read its facts from the `build-<id>` step in `ship.json` (`ship.mjs show`; its `at` is later than the send), because its reply may not come back as a report. When the send fails or no new record appears, the agent is lost: spawn a fresh builder and record that one. Fresh builders get what earlier builders learned from the run notes (`notes.md`), which they read themselves.

In Claude Code, send it with SendMessage to `agent_id`: the continued builder runs in the background, so wait for its task notification.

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
