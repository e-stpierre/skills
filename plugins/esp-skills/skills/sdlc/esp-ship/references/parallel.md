# Parallel Batches

Read this when `milestone next` returns a `batch` of two or more milestones, or a `retry` with a `worktree`. Every command is `node "../../../../scripts/ship.mjs" milestone <cmd> --run-dir <run-dir>`.

`next` returns a `batch` of at most `ship.max_parallel` (default `3`) runnable milestones whose `files` do not overlap. A milestone without files, or whose files cover the whole repository, never runs in a batch.

Batches need parallel subagents and worktrees. When the harness lacks either, build only `milestone` (the first of the batch) in the main tree with the steps for one milestone (see Loop in milestones.md), then run `milestone next` again: it recomputes the batch, so the batch's milestones run one after another in plan order. There are no task branches and no combined gates, since each milestone is built and verified on top of the one before it. Builders of a batch start fresh, and the retries, the halts, the final gates and `state.json` stay the same, so a resume picks up where the build stopped.

## Running a Batch

With both, each milestone of the batch is built on its own branch, `<branch>-<id>`, in its own worktree, and lands on the branch of the run with no pull request. The scripts create, land and remove these branches: never do it with git commands. For a batch:

1. **Worktrees**: `milestone worktree <id>` for each milestone, one after another. It creates the branch from the HEAD of the run's branch and its worktree, sets it up like the task worktree (allow for `worktrees.setup.timeout_minutes`, see workspace.md), and prints `path` and `base`. When it exits 1, leave that milestone out of the batch: `milestone worktree <id> --discard`, then build it alone in the main tree after the batch. The other milestones go on.
2. **Build and verify**: `milestone start <id> --base <base>` for each one, then spawn every builder at once, in parallel, each told to work in its `path`. When a builder returns, record it, if it has an agent ID, with `milestone agent <id> --agent-id <agent-id> --worktree`: a batch builder is never continued. Spawn each verifier in the same worktree as soon as its builder replies `done` with a commit. When a builder replies `partial`, run `milestone finish <id> --status partial --commit <commit> --reason "<what is left>"`, then `milestone start <id>`, and spawn a fresh builder in the same worktree with that commit to amend and the `progress` of the milestone in `state.json`.

   In Claude Code, spawn the builders with several Agent calls in one message.

3. **Integrate**: as soon as a verifier passes, without waiting for the rest of the batch, land that milestone: `milestone integrate <id> --verifier-agent-id <agent-id>` (leave the option out without an agent ID). Land one at a time. Act on `action`:
   - **`landed`**: the milestone is done, and its branch and worktree are gone. `left` names one that could not be removed: the cleanup tries again
   - **`fix`**: it conflicts with a milestone that landed before it. Go to Task Conflict, and land nothing else until it is over
4. **Unverified**: a milestone whose verifier failed is finished as `failed` as usual, with its `--commit`. Its worktree stays, for its retry.
5. **Combined gates**: when the batch is over and two or more milestones landed, run `milestone gates --files <files of the landed milestones>` once in the main tree and run its `commands` (none with `scope: ci`). If one fails, halt the build with a Halt decision (`gates-exhausted`): the combination broke what each milestone passed alone. The full gates still run once in the `final-gates` phase.

## Task Conflict

`integrate` undid the merge, so the branch of the run is clean. One builder brings the two changes together:

1. Delegate to one builder subagent with a fresh context window, briefed with [esp-builder.md](../../../../agents/esp-builder.md) as the `fixer` role (`model` and `effort` from the output), with the usual inputs of the milestone, the step `step`, the working directory `cwd`, and this work item: run `command`, resolve the conflict in `files` so that this milestone and the ones already landed keep working (read their commits), run the scoped gates, and commit with the title `commit_title` (a cherry-pick keeps its own message: `git cherry-pick --continue`). A merge or cherry-pick already in progress in the tree is its own to finish.
2. On `Status: done`, run `milestone integrate <id>` again. It returns `verify` with the `commit` and its `base`, or `fix` again when the work is not finished.
3. **`verify`**: spawn a fresh verifier in `cwd` with the acceptance criteria and the scoped gates of the milestone, that commit, that base and `expected_commits` as the expected commit count. Then `milestone finish <id>` as in that loop, with `--commit <commit>`. The milestone is now a commit of the run's branch, so a retry amends it in the main tree.
4. On any other builder status, abort what is in progress in `cwd` (`git merge --abort` or `git cherry-pick --abort`), then `milestone finish <id> --status failed --reason "conflict with <ids>: <why the builder stopped>"`: `next` returns it as a `retry`.

## Retry in a Worktree

A `retry` whose output has a `worktree` belongs to a batch that was interrupted, or whose verifier failed it. It continues there, with its work:

- **`stage: building`**: run `milestone worktree <id>` (it checks the setup and prints `action: use`), then the steps of Loop in milestones.md for one milestone with `path` as the working directory, a fresh builder recorded with `milestone agent --worktree` (it is never continued), and `milestone integrate <id>` in place of `milestone finish --status done`
- **`stage: conflict`**: its own work is verified and only the merge is left. Run `milestone start <id>`, then `milestone integrate <id>`, and act on its `action`
- To build it alone in the main tree instead, for example when the worktree is broken: `milestone worktree <id> --discard` drops the branch and its commits. Then run `milestone next` again
