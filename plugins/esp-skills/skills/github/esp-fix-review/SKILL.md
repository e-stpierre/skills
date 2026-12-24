---
name: esp-fix-review
description: Resolve PR review comments, failing CI checks, or esp-review findings. Use when asked to fix review feedback or a failing pull request.
argument-hint: "[-l|--internal] [-w|--wait] [-t|--timeout <minutes>] [-m|--max-rounds <n>] [-r|--reviewers <name>...] [-i|--interactive <mode>] [-p|--pr <pr>] [-e|--findings <path>] [-d|--run-dir <path>]"
---

# ESP Fix Review

## Overview

Resolve review feedback under the decision policy, in a bounded number of rounds. In pull request mode, a round handles the new review comments and the failing CI checks of the pull request: fix, commit, push, reply, resolve threads. An invocation runs one round by default; `--wait --max-rounds <n>` covers the whole review loop, re-review waits included. In internal mode (`--internal`), the skill applies the findings of an `esp-review` run to the local branch, with no pull request. Deferred items come back as `Discovered:` lines of the reply.

## Arguments

### Definitions

Read each option by its short or its long name (`-m 2`, `--max-rounds 2` or `--max-rounds=2`).

- **`[-l|--internal]`** (optional): Fix the findings of an `esp-review` run instead of pull request comments. Nothing is pushed and nothing is posted on GitHub.
- **`[-w|--wait]`** (optional): Before round 1, wait until every reviewer has reviewed the head commit and no CI check of that commit is pending (see Waiting for Reviews and Checks). Without it, round 1 starts at once with the comments and checks already there. Ignored with `--internal`.
- **`[-t|--timeout <minutes>]`** (optional): Time limit of each wait. Defaults to `fix-review.wait.timeout_minutes` (30).
- **`[-m|--max-rounds <n>]`** (optional): Maximum number of fix rounds. With `--run-dir`, the count carries over from earlier invocations on the same run; without it, each invocation starts a new count. Defaults to one round in this invocation: fix, push, respond, then stop, without waiting for a re-review. With a value, rounds after the first start after the re-review wait.
- **`[-r|--reviewers <name>...]`** (optional): Reviewer names from `fix-review.wait.reviewers` (`claude`, `codex`) or raw GitHub logins. Repeat the option (`-r claude -r codex`) or give a comma-separated list (`-r claude,codex`). Only their comments are handled, and only they are waited for. Without it, comments from every author except yourself are handled. The `--wait` wait targets `fix-review.wait.default_reviewers`, and the wait between rounds targets the default reviewers that commented on the pull request.
- **`[-i|--interactive <mode>]`** (optional): `off`, `plan` or `all`. Only `all` stops to settle B-Decide and B-Scope items with the user and shows a recap before pushing; `plan` behaves like `off` in this skill. Defaults to `defaults.interactive` (`off`). Non-interactive sessions always use `off`.
- **`[-p|--pr <pr>]`** (optional): Pull request number, `#<number>`, or URL. Defaults to the pull request of the current branch. Ignored with `--internal`.
- **`[-e|--findings <path>]`** (optional): With `--internal`, the `esp-review` findings file (`review-<N>.json`). Defaults to the latest one in `--run-dir`; required with `--internal` when there is no `--run-dir`.
- **`[-d|--run-dir <path>]`** (optional): Run directory owned by a parent skill (esp-ship). The state is `<run-dir>/fix-review.json`, every resolution is logged in `decisions.jsonl`, the wait keeps its progress in `<run-dir>/fix-review-wait.json`, and under esp-ship the outcome is recorded as step `fix-review` (`fix-review-<N>` in internal mode, after `review-<N>`) in `ship.json`. Without it, the state goes to a temporary directory and no run is created.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the classes, risk levels, deferrals, stop conditions and the reply format (Replies), see [decision-policy.md](../../../references/decision-policy.md): read it before classifying the first item
- For the findings file that `--internal` consumes, see [esp-review](../../review/esp-review/SKILL.md): read it when the findings file does not parse as expected
- For the scoped and full gates inside an esp-ship run, see [gates.md](../../sdlc/esp-ship/references/gates.md): read it when `--run-dir` has a `ship.json`

## Core Principles

- Classify every item with the decision policy before acting on it
- Validate each item against the current code: one that no longer holds there (written on an older revision, or already handled) is a Reject with the reason
- Fix production bugs that tests reveal. A test changes only when the code change it covers was intended; silencing, skipping or weakening a test to make CI pass is never a fix
- The script waits, the session sleeps: start the wait, end the turn, and resume on the exit notification. Polling GitHub from the conversation or running `sleep` loops is never the wait
- A review or a check counts only on the current head commit. A push during a wait restarts it on the new head
- Commit (internal mode) or push (pull request mode) only code that passes the full gates, or that `scope: ci` leaves to CI (see Committing Fixes)
- Review fixes are new commits on top of the branch, pushed with a plain `git push`: no amend of a milestone commit, no force-push, no rewrite of pushed history
- Record every resolution with `fix-review.mjs record` when it is made. A handled item is never processed again, and the round limit is never exceeded
- Run every script as a shell command. Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`fix-review.mjs`) or `scripts/<name>` is the plugin's script, `../../../scripts/<name>` from this directory. Replies, thread resolutions and the outcome always go through `fix-review.mjs`
- In GitHub replies, name a finding `item 4` or `finding 4`: GitHub links `#<number>` to an issue

## Skill-Specific Guidelines

### Configuration

Read the sections once at the start:

```bash
node "../../../scripts/config.mjs" get fix-review
node "../../../scripts/config.mjs" get commit
node "../../../scripts/config.mjs" get defaults
node "../../../scripts/config.mjs" get ship
```

With `--run-dir`, add `--run-dir <path>` to each `config.mjs get`: it reads the run's frozen config snapshot (an esp-ship run) in place of the user and project layers, and the live config when the run has none.

If a command exits with code 1 (invalid config), report its error and stop. If it cannot run at all (no `node`), continue with the defaults.

- **`fix-review.max_rounds`** (`3`): esp-ship's round limit, passed here as `--max-rounds`. This skill leaves it unread
- **`fix-review.fix_ci`** (`true`): diagnose and fix the failing CI checks of the pull request head
- **`fix-review.reply_to_rejected`** (`true`): reply with the reason to rejected comments
- **`fix-review.deferred_items`** (`follow-up`): `follow-up` replies, resolves and returns a discovered item. `block` leaves the item open and ends `awaiting-human`
- **`fix-review.wait.reviewers`** (`claude` as `claude[bot]`, `codex` as `chatgpt-codex-connector[bot]` with trigger `@codex review`): reviewer names, GitHub logins and trigger comments
- **`fix-review.wait.default_reviewers`** (`["claude"]`): reviewers waited for when `--reviewers` is not given
- **`fix-review.wait.timeout_minutes`** (`30`): time limit of each wait when `--timeout` is not given
- **`fix-review.wait.absent_minutes`** (`10`): a requested reviewer with no activity on the pull request this long after the first wait is marked `absent` and stops blocking the wait (`--absent-minutes` on the script overrides it, 0 disables)
- **`fix-review.wait.*`** (the other keys): read by `wait-for-review.mjs` itself (polling, trigger comments, checks grace), see `../../../references/config.schema.json`
- **`commit.style`** (`plain`) and **`commit.co_author`** (`true`): the title format and the attribution trailer of the fix commits (see Committing Fixes)
- **`ship.halt_on`** (every key): with `budget`, rounds exhausted with items left halt the task. With `critical-security`, an unfixable critical item halts
- **`defaults.interactive`** (`off`): interactive mode when `--interactive` is not given
- **`defaults.language`** (`en-US`): language of the commit messages

### Scripts

`scripts/fix-review.mjs` keeps the state. Every call takes the same state options for the whole invocation:

- Pull request mode with `--run-dir`: `--run-dir <path>` (state in `<run-dir>/fix-review.json`).
- Internal mode with `--run-dir`: `--run-dir <path> --state <run-dir>/fix-review-<N>.json`, N from the findings file `review-<N>.json`, so each internal round keeps its own round counter, apart from the pull request rounds.
- Without `--run-dir`: `--state <dir>/fix-review.json`, in a new `mktemp -d` directory.

- **Start a round**: `fix-review.mjs round [--max-rounds <n>]` (`{ round, exhausted, last }`)
- **Pull request items**: `fix-review.mjs fetch [<pr>] [--reviewers <a,b>]`
- **Internal items**: `fix-review.mjs internal [<findings>]`
- **CI checks**: `fix-review.mjs checks [<pr>]` (`{ failing, pending, passing }`)
- **Record a resolution**: `fix-review.mjs record --json '<resolution>'`
- **Replies and threads**: `fix-review.mjs respond`
- **Outcome**: `fix-review.mjs outcome [--remaining <n>]` (`{ status, summary, max_risk, commit, pr, outputs, blockers, discovered_items }`)

`fetch` returns `{ pr, url, head, branch, items, skipped, reviewers_seen, pending_github }`. Each item has an `id` (`inline:<id>`, `review:<id>`, `comment:<id>`), its `author`, `bot`, `body`, `path` and `line` for inline comments, `outdated`, and `url`. Your own comments, resolved threads and handled items are left out. `internal` returns items with `id` `finding:review-<N>:F<n>` and the finding's `class`, `severity`, `location`, `fix`, `options` and `recommended`. Failing checks have the `id` `check:<name>@<sha>`.

A resolution:

```json
{
  "items": ["inline:101"],
  "resolution": "fixed",
  "class": "A-Fix",
  "decision": "Fixed the loop bound in sum()",
  "rationale": "the loop skipped the last element",
  "files": ["src/math.js"],
  "commit": "3f2a1c0",
  "reply": null,
  "discovered_item": null
}
```

- `resolution`: `fixed` (A-Fix, B-Decide), `rejected` (Reject), `deferred` (B-Scope, or a valid item outside the task), `skipped` (noise: praise, acknowledgments, bot progress placeholders and summaries without findings; class Reject), or `open` (needs an answer the skill cannot get: B-Decide, B-Scope or Halt).
- `reply`: the text posted on GitHub. Give it for `rejected` (the reason; not posted when `reply_to_rejected` is off), `deferred` (why, and where it is tracked) and `open` (the question). Leave it null for `fixed` and `skipped`.
- `discovered_item`: for `deferred`, `{ type, title, evidence, severity?, files? }` with `type` one of `bug`, `debt`, `security`, `docs`, `test`, `follow-up`, `other`.
- `alternatives`: for B-Decide, the options not taken. `risk` defaults to `medium` for B-Decide, else from the resolution (`low`, `medium` for deferred, `high` for open). Raise it for anything touching security, data or a public API.
- One call can record several items with the same resolution, for example every skipped comment, or the fixes in one commit.

With `--run-dir`, `record` logs the decision (`phase: fix-review`, `x-esp-class`, the comment URLs in `refs`). `respond` then posts the owed replies, resolves fixed and deferred threads (and bot threads it rejected), and minimizes fixed bot comments. An item whose GitHub action failed stays pending, and the next `respond` retries it.

### Waiting for Reviews and Checks

The wait command:

```bash
node "../../../scripts/wait-for-review.mjs" <pr> --reviewers <a,b> --checks [--timeout-minutes <n>] --state <state-file> [--run-dir <path>]
```

- `--reviewers`: the reviewer names joined with commas. Leave it out to wait for `fix-review.wait.default_reviewers`. For a checks-only wait, pass `--reviewers ""`: `--checks` still waits for the checks. `--timeout-minutes`: the `--timeout` value, left out without it.
- `<state-file>`: `<run-dir>/fix-review-wait.json` with `--run-dir` (the script's default), else a file in the temporary state directory. The script posts the trigger comments itself when `fix-review.wait.auto_trigger` is on.
- The wait is done when every reviewer reviewed the head commit (or is `absent`, see below) **and** no check is pending. A failing check never ends it early: the reviews are always awaited, so one round fixes both. Its outcome carries `outputs.checks` (`{ failing, pending, passing }`). The wait belongs to this step: keep its outcome, and record nothing for it.
- Progress goes to stderr, and the outcome JSON goes to stdout. Read its `status`, not the exit code: `done`, `awaiting-human` (timeout) and `failed` (closed pull request, `gh` failed 5 times in a row). The script exits 0, 1 for `failed`, and 2 on a usage error.

How a review counts, for each reviewer on the head commit, strongest first: a pull request review by its login on the head SHA; a comment by the login with a machine-readable review state for the head SHA marked completed (Codex posts only that summary when it has no findings); a comment by the login, created or edited after the head commit date, that is not a progress placeholder. Logins match case-insensitively, with or without the `[bot]` suffix. A reviewer with `fix-review.wait.reviewers.<name>.reactions` configured also counts through a reaction on the pull request description, added at or after the head commit: a `done` reaction (`+1` for Codex) means reviewed with no findings, an `in_progress` one (`eyes`) means the review started. A reviewer with no review, comment or reaction on the pull request, on any commit, `absent_minutes` after the first wait gets the status `absent`: it stops blocking the wait, and `outputs.reviewers` and `outputs.absent` name it. With `fix-review.wait.auto_trigger` on, the absent window restarts when the wait posts the reviewer's trigger comment or finds one already posted since the head commit, even for a reviewer already absent, and a reviewer is never newly absent before it is triggered on the head.

Pick the launch mode from the harness, in this order:

1. **Background with exit notification**, when the harness supports it (with a command timeout above the wait timeout): start the command in the background, tell the user what is being waited for, and end the turn. The next action is reading the exit notification.
   - In Claude Code, run the command with the Bash tool's `run_in_background`.
2. **Foreground** otherwise: run the same command in the foreground with the longest shell timeout available and wait for it. The outcome is the same either way. If the shell kills it first, run the same command again with the same `--state` file: an interrupted wait keeps its clock, so the total wait still honors the timeout.

While it runs, the same command with `--once` checks once without waiting, and the state file shows the last poll.

Outcomes:

- **`done`**: run the round with the comments that arrived and the failing checks in `outputs.checks.failing`
- **`awaiting-human`** (timeout): in an interactive session (not a non-interactive session, not a subagent), ask whether to wait again or continue with what arrived, "wait again" first. On "wait again", run the same command with the same `--state` file. In a non-interactive session or a subagent, continue with the comments and checks that arrived. With `--run-dir`, log the choice with `runs.mjs decision` (`phase: fix-review`, `source: operator` for an answer, `policy` for the non-interactive continue)
- **`awaiting-human`** with `outputs.checks.held`: GitHub holds the CI of the head commit until a person approves it. Waiting again or fixing does not start it: report the links and stop, with the items left as `--remaining`
- **`failed`**: report the summary and go to the outcome with the items left as `--remaining`

### Classifying Items

The decision policy defines the classes and what each one does. For pull request comments, `outdated: true` is a hint, never a verdict: such a comment is a Reject only when it no longer holds on the current code.

In internal mode, the finding's class is the reviewer's verified proposal: A becomes A-Fix, a B-Decide applies its `decision` line when it has one, else its `recommended` option. Re-check each finding against the code first: reject one you can prove wrong, with the reason.

A critical security or data-loss item that you cannot fix with high confidence is a Halt (`critical-security`) when that key is in `ship.halt_on`: record it as `open`, fix nothing it touches, and end the round.

### Committing Fixes

- Group the fixes of a round by size. Small, local fixes go together in one commit, whose body lists each fix with its item URL or finding ID. A large or structurally separate fix gets its own commit. A fix that answers both a comment and a failing check is one commit that names both.
- Titles follow `commit.style`: `plain` gives `Fix review findings: <summary>` and `Fix CI: <summary>`, `conventional` gives `fix(review): <summary>` and `fix(ci): <summary>`.
- Commit with git directly, with the message in `defaults.language`. Every other title and trailer rule (the `commit.co_author` trailer included) follows [esp-commit](../../git/esp-commit/SKILL.md).
- While fixing, run the scoped checks of the files you touched: `node "../../../scripts/gates.mjs" resolve --project-dir <repo> --files <a,b>`, plus `--run-dir <path>` when given (the run's plan and frozen config), returns them as `commands`; without a plan it returns the full gates, so run only the ones that cover those files. Then run the full gates once (`gates.mjs resolve --project-dir <repo>`: `ship.gates`, else detected from the project files) before the commit in internal mode, or before the push in pull request mode. With `scope: ci` in the output, CI is the full check: run only the check that failed, narrowed to what failed, and none for a review comment, and name what did not run as skipped, never as passed. If they fail and you cannot fix them, revert that fix, record the item as `open` with the failure, and continue with the others.

### CI Checks

When `fix-review.fix_ci` is on, in pull request mode, after the comments of a round:

1. Take the failing checks: `outputs.checks.failing` of the wait that started the round, else `fix-review.mjs checks`. Never start a `gh pr checks --watch`: a check still pending is handled in the next round, after the next wait.
2. For each failing check not yet `handled` (`fix-review.mjs checks` gives the `check:` IDs and the `handled` state): read its log (`gh run view <run-id> --log-failed`, the run ID from the check `link`), find the root cause, reproduce it locally with the matching project command, and fix it.
3. Lint and format failures: run the project's auto-fix command when it has one. Test failures: fix them as Core Principles says for tests.
4. Record each check with its `check:` ID: `fixed` with the commit, or `open` with the diagnosis when you cannot fix it. A check left `open` is offered again to the next round or session, with `last_diagnosis`: start from it, and try another cause. Within one round, a check you recorded is done.

### The Round Loop

A round is: fetch, classify, fix, commit, push, respond. Between rounds, the bots re-review the new head and the checks run again:

- Wait only when `-m|--max-rounds` was given, the round pushed a commit, and the limit is not reached (`last` is false). The reviewers are the `--reviewers`, else the `fix-review.wait.default_reviewers` in `reviewers_seen`; with none, the wait covers the checks only (`--reviewers ""`).
- Wait with the command of Waiting for Reviews and Checks, `--checks` included.
- Stop the loop when the wait ends `failed`, or `awaiting-human` with no choice to continue, when a fetch returns no items and no failing check, or when `round` returns `exhausted: true`. Count the items still unhandled at that point: they are `--remaining <n>` for `outcome`.

### Interactive Fix-Review

In `all` mode, standalone and in an interactive session:

1. After classifying a round, show the items grouped as A-Fix, B-Decide, B-Scope and Reject.
2. For each B-Decide item, ask which option to apply, with the recommended one first. For each B-Scope item, ask whether to defer it, fix it now, or reject it.
3. Before pushing, show the recap: commits, replies to post, items deferred. Push only after the user agrees.

Record each answer with `source: operator`. In every other mode, apply the Autonomous behavior of [decision-policy.md](../../../references/decision-policy.md).

## Instructions

1. **Parse arguments**: read every option by its short or long name, and collect the reviewer names of every `-r|--reviewers` value. Resolve the interactive mode (`-i|--interactive`, else `defaults.interactive`, `off` in a non-interactive session). `-l|--internal` with neither `-e|--findings` nor `-d|--run-dir` is a usage error: report it and stop.
2. **Load configuration** (see Configuration).
3. **Check prerequisites**: in pull request mode, `gh auth status` must succeed and the pull request must exist and be open. The working tree must be clean and on the pull request branch (internal mode: on the branch that was reviewed). Otherwise report it and stop.
4. **Prepare the state**: pick the state options of the mode (see Scripts), creating the temporary directory when there is no `--run-dir`. Every later `fix-review.mjs` call carries them.
5. **Wait** (`--wait`, pull request mode): run the wait (see Waiting for Reviews and Checks) and handle its outcome. Done when the script has exited and the outcome says to continue.
6. **Start a round**: run `fix-review.mjs round --max-rounds <n>`, with the `-m|--max-rounds` value when given. Without it, `<n>` is the number of rounds already in the state file (`rounds` of `fix-review.json`, 0 for a new state) plus one, so this invocation runs exactly one round. If it returns `exhausted: true`, go to step 12.
7. **Fetch items**: `fix-review.mjs fetch [<pr>] [--reviewers <a,b>]` (the `--pr` value, the reviewer names joined with commas), or `fix-review.mjs internal [<findings>]` (the `--findings` value) with `--internal`. If `pending_github` is not empty, run `fix-review.mjs respond` first: a previous run stopped before replying.
8. **Classify and resolve** (see Classifying Items): read the code each item points at, decide its class, apply the fixes, and record each resolution that needs no commit. Record noise as `skipped` in one call. The step is done when every fetched item is either fixed in the working tree (recorded in step 10, with its commit) or has a recorded resolution.
9. **Fix CI** (pull request mode, `fix_ci` on, see CI Checks): done when every failing check is recorded `fixed` or `open`.
10. **Commit, push and respond** (see Committing Fixes): run the full gates, commit, then record the fixed items with their commit. In pull request mode, `git push`, then `fix-review.mjs respond`. In `all` mode, show the recap before pushing. Internal mode never pushes. Done when every fixed item has its commit recorded and, in pull request mode, `pending_github` is empty.
11. **Next round** (see The Round Loop): with `-m|--max-rounds` and rounds left, wait for the re-review and the checks, then go back to step 6. Otherwise stop, with no wait.
12. **Outcome**: `fix-review.mjs outcome --remaining <n>`. Under esp-ship (`--run-dir` with a `ship.json`), pipe it into `ship.mjs record <step> --run-dir <path>` (`fix-review`, or `fix-review-<N>` in internal mode for findings `review-<N>.json`).
13. **Report** (see Output Guidance), then the reply.

## Output Guidance

A short report per category, then the reply of `../../../references/decision-policy.md` (Replies), built from the outcome:

```markdown
### Fix-review: PR 42, 2 rounds

- **Fixed** (2 commits): off-by-one in `sum()` (codex, inline), missing divide test (claude), lint failure in CI
- **Rejected**: null check in `src/cli.js` (input is validated in `parse()`), replied
- **Deferred**: rename `getUser()` to `fetchUser()` (public API), follow-up item, replied and resolved
- **Open**: none
- **Pushed**: yes, head 9b8e7d6
```

```markdown
Status: done
Commit: 9b8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e
Summary: Fix-review of PR 42 over 2 rounds: 2 fixed, 1 rejected, 1 deferred, 1 CI fix.
Discovered: follow-up - Rename getUser() to fetchUser() - https://github.com/o/r/pull/42#discussion_r1
```

The outcome `status` is `awaiting-human` when an item is `open` (each open item is a line of `blockers`), and `halted` when the rounds ran out with items left and `budget` is in `ship.halt_on`. Map it to the reply status as Replies says.
