# Pull Request Tail

The phases both tracks share once the work is committed: `pr`, `fix-review` and `merge`. Each fix round starts with a wait for the reviews and the CI checks of the head commit, run by this session as step `fix-review-wait` of the `fix-review` phase. `--no-pr` drops the tail, and `--no-merge` or `--merge-policy none` drops the merge. An adopted pull request (`--pr`) skips the `pr` phase and starts at the review wait.

`base sync -> PR -> [wait (reviews + checks) <-> fix rounds] -> update description -> merge (esp-merge, or the human merge wait) -> [blocked: one more fix round, while attempts are left] -> cleanup`

## Base Sync

Before the pull request opens, `origin/<base>` is merged into the branch when it moved since the branch started (another pull request merged meanwhile), so the pull request and its checks see the code that will land. A merge keeps the pushed history, so nothing is force-pushed. Only a pull request that lands by rebase is rebased instead, since a merge commit would break it: `base-sync` decides it from `merge.method` and the repository settings, and says so in `reason`. It runs in this session, at the start of the `pr` phase, in `cwd` from `next`:

1. Run `ship.mjs base-sync --run-dir <run-dir>`. It fetches `origin/<base>` in the workspace (the task worktree, else the project directory) and prints `{ action, base, onto, behind, branch_base }`: `onto` is the `origin/<base>` commit, `behind` the commits the branch lacks. With `action: none` (an up-to-date branch, or an adopted pull request, with a `reason`), go to Pull Request. A resumed `pr` phase whose base sync stopped midway gets `action: gates` (the sync is recorded and its gates did not run, or failed): go to step 4; or `action: push` (gates passed): go to step 5. A base conflict whose builder was interrupted gets `action: fix`: go to Base Conflict.
2. With `action: merge`, run `git merge --no-edit origin/<base>`. With `action: rebase`, run `git rebase origin/<base>`. On a conflict, abort it (`git merge --abort` or `git rebase --abort`, never resolve it here), then `ship.mjs base-sync --record --result conflict --reason "<conflicting files>"`, and act on `action`: `fix` goes to Base Conflict, `stop` ends the task.
3. After a clean one, record it: `ship.mjs base-sync --record --result merged` (or `rebased`). It moves `base_sha` to the new merge-base, so `scope`, the review gate and the outcome count only the task's own changes.
4. Run the full gates in `cwd` (the `commands` of `ship.mjs milestone gates --run-dir <run-dir> --project-dir <cwd>`, see gates.md), then record them: `--record --result pass`, `--record --result skipped --reason "left to CI"` when the output has `scope: ci` (run nothing), or `--record --result fail --reason "<gate>: <first error>"`. A failure halts the task with `gates-exhausted` (a `failed` stop when `gates-exhausted` is not in `ship.halt_on`): read `action` (`recorded`, `stop` or `halt`) and end the task on `stop` or `halt`.
5. After the gates pass, when the branch is already on `origin` (`git ls-remote --exit-code --heads origin <branch>` exits 0), push it in `cwd`: `git push origin HEAD:<branch>`, with `--force-with-lease` only when the output has `force: true` (a rebase). A branch not yet on `origin` is pushed by the Pull Request step.

A base that moves again while the pull request is open is esp-merge's to handle: it brings the base in the same way, before the merge.

### Base Conflict

Other work often lands while a task runs, and a conflict with it rarely needs a person. `action: fix` starts one builder on it (`role`, `model`, `effort`, `step`, `merge`, `commit_title` and `reason` in the output):

1. Delegate to one builder subagent with a fresh context window, briefed with [esp-builder.md](../../../../agents/esp-builder.md) as the `fixer` role (without subagents, follow it in this session), with the plugin root (`<plugin-root>`, see Phase Subagents in SKILL.md), the run dir, the plan path or the request, `step`, `cwd`, and this work item: merge `merge` into the branch with `git merge`, resolve every conflict so that both changes keep working (read the commits of the base that touched these files), run the full gates (none with `scope: ci`: say so in the work item), and commit the merge with the title `commit_title`. A merge already in progress in the tree is its own to finish.
   - In Claude Code, it is the `esp-skills:esp-builder` agent type
2. On `Status: done`, record it: `ship.mjs base-sync --record --result merged`. It checks that the branch contains the base and moves `base_sha`. The full gates of the builder count as the gate run, so go to step 5 of Base Sync.
3. On any other status, run `git merge --abort` when a merge is in progress, then record `--result conflict --reason "<conflicting files>: <why the builder stopped>"`: it stops the task `awaiting-human`, and the conflict is the question. A resumed run tries again from step 1 of Base Sync.

## Pull Request

`next` returns `phase: pr` with `draft`: `true` when the run was started with `--draft`, else `pr.draft`. The pull request opens as a draft or ready from the start, and esp-ship never changes it.

1. `phase pr --status started`, then run the Base Sync.
2. With `pr.body_from_run`, write the description in this session, which knows the run: follow [pr-description.md](../../../../references/pr-description.md) until `runs.mjs pr-check --run-dir <run-dir>` prints `valid: true`.
3. List the commits to push that this run did not make: `git log --format='%h %an %s' origin/<base>..HEAD`, less those of the milestones, the fixes and the base sync. Work of others on the branch goes out with yours, so log one low-risk decision that names each one, and name them in the report. Stop with `awaiting-human` only when one reverts or breaks the work of this run.
4. Spawn the `mechanical` phase subagent on `skills/git/esp-pr/SKILL.md` with `--base <base> --run-dir <run-dir> --title "<title>"`: this session writes the title from what the run shipped, per `commit.style` and the title rules of the repository (AGENTS.md or CLAUDE.md), with no local plan or milestone number (add `--draft` when `next.draft`). esp-pr pushes the branch itself and publishes `<run-dir>/pr-body.md` as written. On the inline track, this session may do the same steps itself instead of spawning: `git push -u origin <branch>`, then `gh pr create --base <base> --title "<title>" --body-file <run-dir>/pr-body.md` (add `--draft` when `next.draft`).
5. `phase pr --status done --pr <url>`, with the URL from the `Summary:` of the esp-pr reply (or from `gh pr create`).

## Review and Checks Wait

`next` returns `phase: fix-review` with `rounds` (the cumulative round number), `wait_step: fix-review-wait` and `wait_checks: true`, plus `reviewers` (the names recorded in `ship.json`, or the ones a resume replaced them with; absent when none were given) and `checks_grace_seconds: 0` for a run started with `--checks none-expected`. The wait runs in this session: the wait script wakes it on exit, so the wait costs no tokens and no subagent sleeps through it.

1. `phase fix-review --status started` (first round only).
2. Start the wait: `node "../../../../scripts/wait-for-review.mjs" <pr url> --checks --reviewers <names> --run-dir <run-dir>` (`<names>` is `reviewers` of the `next` action; leave `--reviewers` out when it is absent: the script uses `fix-review.wait.default_reviewers`). When `next` gives `checks_grace_seconds`, add `--checks-grace-seconds <n>`: with `0`, a head with no checks is not pending, so a pull request that runs no checks does not wait for checks to register. The script posts trigger comments itself when `fix-review.wait.auto_trigger` is on, keeps its clock in `<run-dir>/fix-review-wait.json`, and is done when every reviewer reviewed the head commit and no check is pending. Run it in the background with an exit notification when the runtime has it (with a shell timeout above `fix-review.wait.timeout_minutes`), and end the turn: the next action is reading the exit notification. Without background execution, run it in the foreground with the longest shell timeout. If the shell kills it first, run the same command again: the state file keeps the clock, so the total wait still honors the timeout.
3. Record the wait: pipe its output into `ship.mjs record fix-review-wait --run-dir <run-dir>`. Read its `status`, not the exit code: a timeout is `awaiting-human` with exit 0.
4. `ship.mjs pr-loop --after wait`:
   - **`fix`**: run a fix round. `failing_checks` names the checks that failed on the head. With `timed_out: true`, log a B-Decide decision: the comments and checks that arrived are fixed without waiting longer
   - **`stop`**: the task ends (the stop is recorded), for example on a closed pull request, or when GitHub holds the CI of the head commit for an approval (`awaiting-human`, with the link: no fix round starts it, and a resumed run waits again)

## Fix Rounds

1. In `all` mode, run the before-round checkpoint (below).
2. Spawn the `fixer` phase subagent on `skills/github/esp-fix-review/SKILL.md` with `--max-rounds <round> --pr <pr url>` (`round` from the `fix` action of `pr-loop --after wait`, and `--reviewers <names>` from `reviewers` of the `next` action when present), without `--wait`: this session already waited. One round per spawn, so the subagent never waits for a re-review itself. It fixes the comments and the failing checks of the head in the same round. In `all` mode, put the checkpoint answers in `<extra context>`.
3. `ship.mjs pr-loop --after fix`:
   - **`wait`**: the round pushed commits and rounds are left. Wait again (Review and Checks Wait, step 2), then run the next fix round
   - **`merge`**: record `phase fix-review --status done`
   - **`stop`**: the task ends, for example with review items left open (`awaiting-human`, the pull request left open)
4. In `all` mode, run the after-round checkpoint (see [checkpoints.md](./checkpoints.md)).

### Before-Round Checkpoint

Only in `all` mode, before each fix round. This session shows the round and asks, so the fixer subagent applies answers instead of the autonomous column of decision-policy.md:

1. Fetch the items of the round: `node "../../../../scripts/fix-review.mjs" fetch <pr url> --run-dir <run-dir>`, with `--reviewers <names>` from `reviewers` of the `next` action when present. Take the failing checks from `failing_checks` of the `fix` action.
2. Classify each item and each failing check per decision-policy.md (A-Fix, B-Decide, B-Scope, Reject), and show them grouped by class, one line each with its reviewer and location.
3. Ask for each B-Decide item (its options, the recommended one first) and each B-Scope item (defer, fix now, reject; defer recommended). A-Fix and Reject items follow the recommendation unless the user says otherwise. With no B items, show the groups and continue.
4. Log each answer with `runs.mjs decision --run-dir <run-dir>` (`phase: fix-review`, `source: operator`, the item in `refs`), then pass the answers to the fixer in `<extra context>`: per item, its ID or URL, the class and the chosen action.

## Merge

`next` returns `phase: merge` with `merge_policy` (`auto` or `human`; `none` skips the phase) and `checks` (`required` or `none-expected`).

1. With `pr.body_from_run`, update the description for what the fix rounds changed, per Updating in [pr-description.md](../../../../references/pr-description.md), then, when it changed, `gh pr edit <url> --body-file <run-dir>/pr-body.md`. Skip this step for an adopted pull request: its description belongs to its author.
2. In `all` mode, run the before-merge checkpoint (see [checkpoints.md](./checkpoints.md)).
3. `phase merge --status started`, then merge per `merge_policy`:
   - **`auto`**: first wait for CI in this session, so no subagent waits through it: run `node "../../../../scripts/merge-ready.mjs" check <pr url> --wait --run-dir <run-dir>` (plus `--checks none-expected` when `checks` says so) in the background with an exit notification, as for the review wait. Skip it with `merge.use_auto_merge`. Once it exits, whatever its `outcome`, spawn the `fixer` phase subagent on `skills/github/esp-merge/SKILL.md` with `--pr <pr url>`, plus `--checks none-expected` when `checks` is `none-expected`
   - **`human`**: a person merges. Run `node "../../../../scripts/merge-ready.mjs" wait-merge <pr url> --run-dir <run-dir>` in this session, in the background with an exit notification as for the review wait (with a shell timeout above `merge.human_wait_minutes`), and pipe its output into `ship.mjs record merge --run-dir <run-dir>`. It never merges: it polls until the pull request is merged (`merged`, with `outputs.merge_commit`), closed (`failed`) or still open at the deadline (`awaiting-human`). The deadline is kept in `<run-dir>/merge-wait.json`, so a rerun after the shell killed it keeps the first one, and a rerun after an `awaiting-human` deadline (for example on `--resume`) starts a new one
4. `phase merge --status done` when it ended `merged` or `done`. Otherwise run `ship.mjs pr-loop --after merge`, which reads the recorded merge step:
   - **`repair`**: failing checks, unresolved threads or requested changes block the merge, and an attempt is left (`attempt` of `max_attempts`, `fix-review.max_ci_attempts`). The `fix-review` phase is open again: go back to the loop, and run its wait and its fix round as usual. In the fixer's `<extra context>`, name the `failing` reasons, and say that an earlier fix did not clear them: find the root cause again instead of repeating it
   - **`stop`**: the stop is recorded, with the pull request left open. `awaiting-human` when the attempts are used up, when what blocks the merge needs a person (an approval, a branch rule, a draft), on a conflict, or when a human merge wait reached its deadline; `failed` when the pull request was closed without merging
   - **`merge`**: the merge subagent recorded nothing. Run the merge once more, then `ship.mjs stop --status failed` when it still records nothing

A fix round started for failing checks counts as an attempt too, so the attempts cover the whole run, not only those after a blocked merge. `--resume` of a run stopped here gives it the same number of attempts again.

## Cleanup

Once the merge is recorded, `next` returns `action: cleanup`. Run `ship.mjs cleanup --run-dir <run-dir>` from the `cwd` it gives (the main repository), never from the task worktree: a directory in use cannot be removed on Windows. It is a command, not a phase, and this session runs it itself:

- **What it does**: brings the checkout to the new base (`origin/<base>`), and deletes the local branch, the task worktree and the task branches a parallel batch left. It keeps the facts of the outcome first
- **What it keeps**: uncommitted changes and the branch they are on, a branch with commits that are not in the pull request, a task branch whose milestone is not done, a checkout that moved on to other work (only its local base moves), and whatever `worktrees.cleanup: never` or `merge.delete_branch: false` protects
- **A session worktree** (one the harness created, not under `worktrees.root`): it is detached at the new base, never removed
- **With `--parent-run`**: only what this run created is removed. The main checkout belongs to the parent run

Read its `status`, then run `next` again: `done`, `partial` (something was kept: name it in the report) and `failed` all go on to the outcome, since the merge itself is done. `pending` means that the pull request is not merged yet, or could not be read, and that nothing changed.

It also works after the run ended with the pull request open (`--no-merge`, a merge queue, a person who merges later): run it again, or resume the run, once the pull request merged. It then records the merge, and the outcome becomes `merged`: write `summary.md` and the run status again (steps 8 and 9 of SKILL.md).
