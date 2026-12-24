# Recovery and Triage

How this session answers a failure with a decision instead of a stop: the first response to each case `orchestrate.mjs record` names, the difficulty that picks the model of a fix or an investigation, the triage of a bug a child found, and how to tell an important decision from a routine one.

Paths here are relative to this file's directory. `orchestrate.mjs` is `node "../../../../scripts/orchestrate.mjs"`, `runs.mjs` is `node "../../../../scripts/runs.mjs"` and `config.mjs` is `node "../../../../scripts/config.mjs"`; every `orchestrate.mjs` command below takes `--run-dir <run-dir>`.

`event -> record -> response.action -> carry it out -> tell the next child -> start what is ready`

## Reading a Response

`record --unit <id> [--case <case>] [--until <time>]` reads the report of the child and its esp-ship run, checks a merge on GitHub, and prints `{ case, status, reason, response, recoveries, max_recoveries, last_attempt, dependents }`:

- **`case`**: what happened (see Recovery Cases). The files name it; `--case` names what they cannot show (a dead or quiet session, a permission prompt) or corrects a wrong guess
- **`response.action`**: the first response, one of `none` (the unit landed), `resume`, `fix`, `investigate`, `decide`, `ask-owner`, `wait` or `critical-stop`. `response.note` says it in one line, `response.importance` gives the kind of a `decide`, `response.resume.how` says how a resumed child starts (`resume`, `adopt` or `start`), and `response.open_units` lists the fix and investigate units still open
- **`recoveries`** of **`max_recoveries`** (`orchestrate.max_recoveries`, 2): what this unit used. The count starts again when the unit advanced since its last record (a milestone finished, its pull request opened)
- **`last_attempt`**: `true` once the unit used them all: this recovery is the last one before the owner is asked, and `child start` runs it on `orchestrate.models.last_attempt`, a stronger model with a fresh context. A `fix` or `investigate` unit added for it gets that model too. Tell the child what the earlier attempts tried, as notes. The failure after it becomes `repeated-failure`
- **`dependents`**: the units that wait for this one. Name them when you tell the owner what a stop holds

`record` logs its own decision. Log yours (the difficulty, the triage, a deferral) with `runs.mjs decision --run-dir <run-dir> --json <entry>` when you make it, with the unit ID in `refs`.

### Telling the Next Child

A child knows only its brief, and `child start` writes the brief from the files: the decisions whose `refs` name the unit, the run notes of the unit, and the answers and defaults of the queue items it raised or that block it. So what the next child must know goes into a file before `child start`:

- **A resumed unit**: one note per fact, `runs.mjs notes --append "<fact>" --milestone <unit> --run-dir <run-dir>`. A fact with its evidence (`CI test checkout.spec fails on main since #41: see <run-dir>/units/I1/result.md`), never a diary of the recovery
- **A new fix or investigation**: its `--brief` of `unit add`, which holds the task, the evidence (paths of run directories, `result.md` files, pull request and check URLs) and what done means. Keep it under ten lines: point to files, do not copy them
- **A running child**: a message to its session only for an answer of the owner that `answer` routes there (see owner.md)

## Recovery Cases

Each entry names the facts to read, the first response, what the next child is told, and when to stop trying. A case that counts uses one recovery of the unit; one that only waits for a reset or for the owner does not. "At `max_recoveries`" below means after the last attempt that follows them.

A pull request the owner merged by hand lands with `record --unit <unit>` whatever the status of its unit, and drops the fixes only that unit waited for.

### `paused`: A Child Stopped at a Clean Boundary

- **Facts**: the report status `paused`. Nothing failed: the owner stopped the child, or it runs an esp-ship older than 0.21.0 that paused on its context
- **First response**: none beyond `record`. The unit is `pending` with `resume: true`, and the brief offers it at step 3 of the loop; `child start` gives the child `esp-ship --resume`. The worker of the unit keeps it. Does not count
- **Next child**: nothing new; its brief already says to resume the run
- **Stop trying**: never on its own, since it does not count. When a child pauses for the third time in a row with no milestone finished since the first pause, record it with `--case failure` instead

### `time-budget`: The Wall Time of esp-ship Ran Out

- **Facts**: the halt key `budget`, and whether a task was finished since the last start (`record` reads it). The progress lines of the esp-ship run say how far it went
- **First response**: `resume` when a task was finished since the last start. With no progress, `record` answers `investigate` instead: `unit add <inv-id> --kind investigate --blocks <unit> --brief "<unit> spent its time budget with no task finished: find what loops or waits"`
- **Next child**: for a resume, nothing new. After an investigation, its findings as notes of the unit
- **Stop trying**: at `max_recoveries`; a second time budget with no progress after an investigation is a `decide` on scope (split the milestone), not a third resume

### `conflict`: A Rebase or Merge Conflict

- **Facts**: the branch of the unit, its pull request, the files in conflict (from the report or the esp-ship blockers), and whether another unit merged the other side
- **First response**: `unit add <fix-id> --kind fix --branch <unit-branch> --blocks <unit> --title "Resolve the conflict of <unit>" --brief "<files> conflict with <what merged>: merge the latest base into the branch, resolve so that both changes keep working, run the gates, push"` (a rebase instead when the repository lands pull requests by rebase). Rate its difficulty (see Difficulty and Models), then the unit resumes after it. Never resolve a conflict in this session
- **Next child**: the fix gets the files and the merged pull request that caused it. The resumed unit gets a note that the fix brought the base into its branch
- **Stop trying**: at `max_recoveries`. A conflict that comes back on the same files after a fix means two units should not overlap: hold the next one with a note, and run them in sequence

### `verification`: Verification or Gate Attempts Used Up

- **Facts**: the halt key `gates-exhausted`, the verifier reports and the failing commands in the esp-ship run directory (paths only: this session does not read the code). Whether the fix is already committed
- **First response**: `unit add <inv-id> --kind investigate --blocks <unit> --brief "Why do the gates of <unit> still fail after <n> attempts: <failing command>. Evidence: <run-dir of the unit>"`. Once it lands, read its `result.md`, append its cause and recommended fix as notes of the unit, and the unit resumes. When the fix was already committed and only the attempts ran out, the investigation is `low`, often a confirmation
- **Next child**: the cause, the recommended fix and the file of the result, as notes
- **Stop trying**: at `max_recoveries`. When `result.md` says the criterion cannot be met as written, it becomes a `decision` (see below)

### `ci`: CI Fails on Something the Branch Did Not Touch

- **Facts**: the failing check and test, whether the branch touches its files, and whether the same check fails on the base branch (the investigation answers this)
- **First response**: `unit add <inv-id> --kind investigate --blocks <unit> --brief "CI fails on <test>, which <unit> did not touch: is the base branch broken? Evidence: <check URL>"`. When the result says the base branch is broken: one `fix` unit with no `--branch` (it ships its own pull request through esp-ship), `--blocks` every unit the failure stops. Reuse an open fix from `response.open_units` before adding another
- **Next child**: each blocked unit gets a note naming the fix pull request, so it brings the base in after the merge instead of fixing the test itself
- **Stop trying**: at `max_recoveries` for the unit. A base fix that fails is recovered as its own unit; never add a second fix for the same broken test

### `pr-blocked`: The Pull Request Cannot Merge Yet

- **Facts**: the merge step of the esp-ship run: failing checks, unresolved threads or requested changes that esp-ship could not clear in its own attempts (`fix-review.max_ci_attempts`, 2)
- **First response**: `resume`, with a fresh worker on the last-attempt model: `unit retry <unit>` is not needed, the brief offers the unit again. Its resumed run gets the same number of attempts again. When the report says the base branch is broken, record it with `--case ci` instead
- **Next child**: one note with what the first worker tried and what still fails
- **Stop trying**: after that one fresh worker. The next `pr-blocked` of the unit is a `repeated-failure`, and the owner is asked. It has its own count, which progress does not reset

### `merge-wait`: The Checks or the Base Kept Moving

- **Facts**: the merge step ended `pending` (checks still running) or `behind` (the base moved)
- **First response**: `resume`: the run waits again and merges
- **Next child**: nothing new
- **Stop trying**: at `max_recoveries`

### `decision`: A Criterion That Cannot Be Met, or a Choice of the Owner

- **Facts**: `response.importance` (`scope`, `irreversible`, `critical-security`, `product` or `owner-only`), the question the child raised, and the options it gave
- **First response**: raise it, `queue add --unit <unit> --kind question --title "<the choice in one line>" --choice "<a>" --choice "<b>" --recommended a --blocks <unit>`, then `decide --item <AO-n> --importance <kind>`. With `apply` or `ask-and-apply` the default is in place: `unit retry <unit>`, and ask the owner for `ask-and-apply` (see owner.md). With `ask-and-wait` the unit waits; once the owner answers, `answer --item <AO-n> --option <letter>`, then `unit retry <unit>`. Re-rate `response.importance` when the files guessed wrong (see Important or Routine)
- **Next child**: nothing to write: its brief lists the default or the answer of the item that blocks it
- **Stop trying**: at `max_recoveries`; an answer that leaves the criterion unmet goes back to the owner, never to a third child

### `died` and `quiet`: The Child Ended or Stopped Moving

- **Facts**: `child state <unit>` (`gone` or `idle` with no report), the pull request of the unit and its esp-ship run directory. A child can merge and die before it reports
- **First response**: for `quiet`, `child stop <unit>` first. Then `record --unit <unit> --case died` (or `--case quiet`): it checks the pull request on GitHub and lands a merged unit; otherwise it answers `resume`, and the brief offers a child that continues the run (`resume`), adopts its open pull request (`adopt`) or starts anew (`start`)
- **Next child**: a note only when the last progress line of the run says what was half done
- **Stop trying**: at `max_recoveries`. Two deaths in the same step suggest a cause outside the unit (memory, a hung command): investigate before the next start

### `permission`: The Child Waits on a Permission Prompt

- **Facts**: the `permission` event and `child state <unit>` (`needs-permission`)
- **First response**: ask the owner to answer the prompt in that session, with the command of `child open <unit>`. Record nothing until it moves. Never stop it to start a child with wider permissions. Does not count
- **Next child**: none; the same child continues
- **Stop trying**: never on a default: the prompt waits for the owner, and the outcome lists it while it does

### `merge-denied`: Auto Mode Refused the Merge

- **Facts**: the report says that auto mode, or the permission check, denied the merge. The pull request is ready, and nothing failed. Auto mode takes consent only from the owner's own words in the session that merges, or from a rule in the owner's settings
- **First response**: tell the owner, with a push when `question` is in `orchestrate.notify`, and give the three ways of `response.owner`, the first two for now and the third for good:
  1. **In the session of the child**: open it with `session.open`, and type `session.type` there. The words name the pull request and the missing review, which auto mode asks for
  2. **On GitHub**: merge the pull request
  3. **The merge rule**: run `merge-rule` and give its `paste`. Once the owner added it, `unit retry <unit>`: the child resumes and merges. When it is refused again, its session may have read the settings before the change: use one of the first two ways
- **What never works**: an approval the owner gives in this session. When they answer here, say so and give the ways again. Do not note it, message it to the child, raise a queue item for it or retry the unit on it. Never merge it from this session either
- **After the merge**: the `pr-merged` event comes by itself. `record --unit <unit>` lands the unit, then release its worker. Does not count
- **Next child**: nothing new
- **Stop trying**: never on a default. The outcome lists the pull request while it waits

### `usage-limit`: The Account Reached Its Usage Limit

- **Facts**: the reset time in the event. Only a message Claude Code itself wrote counts: a child that talks about usage limits is not limited
- **First response**: `record --unit <unit> --case usage-limit --until <reset time>` for each unit it stopped. Start nothing until the `limit-reset` event; then the brief offers the held units again. With no reset time, `limit clear` once the owner writes. Does not count
- **Next child**: nothing new
- **Stop trying**: never; the limit resets

### `critical`: Billing, an Expired Login, a Missing Secret

- **Facts**: what is missing, which units it stops, and a command that passes once it is fixed (`gh auth status`, a check run, a secret list)
- **First response**: `critical add --units <unit> --action "<what the owner must do>" --cause billing|login|secret|other --check "<command>"`, then push it when `critical` is in `orchestrate.notify`. The wait runs the check; on `critical-cleared`, `critical clear <CS-n> --by orchestrator`, and its units go again. Units it does not hold keep running. Does not count
- **Next child**: nothing new
- **Stop trying**: never on a default: only the owner fixes it. After five failed checks (`check-failing`), tell the owner what is still missing

### `ci-held`: GitHub Holds the CI for an Approval

- **Facts**: the held workflow runs in the report or in the wait or merge step of the esp-ship run. No check starts before a person approves them, usually because a workflow opened the pull request with `GITHUB_TOKEN`
- **First response**: `critical add` as for `critical`, with the action and the check command that `response.note` gives, then push it. On `critical-cleared` the unit goes again. Never merge it without its CI. Does not count
- **Next child**: nothing new
- **Stop trying**: never on a default: only a person approves the run

### `failure`: Any Other Failure

- **Facts**: the report summary and the esp-ship blockers
- **First response**: `unit add <inv-id> --kind investigate --blocks <unit> --brief "<unit> failed: <reason>. Find the cause"`, then follow its result: a note and a resume, a `fix`, or a `decision`
- **Next child**: the cause and the recommended fix, as notes
- **Stop trying**: at `max_recoveries`

### `repeated-failure`: The Unit Used Up Its Recoveries

- **Facts**: `last_case` (what happened this time), the earlier recoveries in `decisions.jsonl`, and the dependents
- **First response**: `record` answers `decide` with importance `repeated-failure`. Raise it with `queue add --unit <unit> --kind failure --blocks <unit>` and choices (retry with a stated change, split the milestone, drop it and its dependents), then `decide`. At `full-auto` the unit is `stuck`: nothing asks, and the outcome reports it. Only the owner sends it again, with `unit retry <unit> --by owner`
- **Next child**: when the owner retries, what changed since the last attempt, as a note
- **Stop trying**: here. This session never sends a repeated failure again on its own, and at `ask-important` it waits for the answer: its last attempt already failed, so no default is applied

A fix or investigation unit that fails is recorded like any other, with its own recoveries. Never add an investigation of an investigation: past its recoveries, ask the owner.

### `release` Units: A Library Is Not Published

A `release` unit has no child, so `record` never reads it: `wait record` stops it with the reason of `release.mjs`.

- **Facts**: the `summary` of the wait, and the pull request or workflow run it names
- **`awaiting-human`**: ask the owner with a push. CI held for an approval, a missing check, a requested change or a merge policy that leaves the merge to a person: nothing else unblocks it. Once it is done, `unit retry <release-id>`: it goes on from what GitHub shows. After a deadline, retry it once without asking
- **`failed`, no changeset**: `unit add <fix-id> --kind fix --repo <library> --blocks <release-id> --files .changeset --brief "Add the changeset of <merged pull requests>: the release workflow opened no version pull request"`. The release starts again after it
- **`failed`, a red check or a workflow that failed twice**: `unit add <inv-id> --kind investigate --repo <library> --blocks <release-id>` with the URL as evidence, then a fix with `--blocks <release-id>` when the cause is in the code. A cause outside it (a registry token, a permission of the app) is a `critical add`
- **Stop trying**: after one fix. The next failure goes to the owner. Never publish by hand, and never merge a version pull request without its CI

## Merge Blocked Causes

The stops that end an unattended loop, and the one response each gets here:

| Cause                                                           | Case           | Response                                                                                            |
| --------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| Conflict with the base, in a tracked log file or a content file | `conflict`     | `fix` unit on the branch: resolve, gates, push; then the unit resumes                               |
| Time budget reached with the work nearly done                   | `time-budget`  | `resume` (tasks were finished since the last start)                                                 |
| Verification attempts used up, with the fix already committed   | `verification` | `investigate` (`low`) to confirm, its result as a note, then resume                                 |
| Failing checks, open threads or requested changes               | `pr-blocked`   | `resume` once with a fresh worker, then the owner                                                   |
| A failing test that came from the base branch                   | `ci`           | `investigate`, then one `fix` pull request on the base that blocks every affected unit, then resume |
| An acceptance criterion that cannot be met, or a design choice  | `decision`     | Queue item and `decide`: at `ask-important`, ask the owner and continue on the default              |
| Auto mode refused the merge of a ready pull request             | `merge-denied` | The owner answers in the session of the child, merges on GitHub, or adds the merge rule             |
| GitHub billing, or a missing production secret                  | `critical`     | `critical add` with a check, push; the units resume on `critical-cleared`                           |

Only the last three need the owner. A refused merge and a critical stop hold their unit while they wait.

## Difficulty and Models

A `fix` or `investigate` unit gets a model from its difficulty, from the builder tiers of the frozen configuration: `config.mjs get defaults.models.builder --run-dir <run-dir>` (by default `trivial` Haiku, `low` Sonnet, `medium` Opus at medium effort, `high` Opus at high effort). Pass them to `child start <unit> --model <model> --effort <effort>`; `--orchestrator-model` keeps any of them at or below this session's model. Rate from the facts of the case, never from the code:

| Difficulty | Fits when                                                                                                         | Examples                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `trivial`  | One mechanical step, with the answer known: no judgment of behavior                                               | A lockfile conflict, a regenerated snapshot, a version bump on both sides      |
| `low`      | One file or one log, with a clear message, and the intent of each side is plain                                   | A conflict in a list of content entries, a lint failure, confirm a gate passes |
| `medium`   | Code on both sides of a conflict, a failure whose cause is not in its message, or several logs to compare         | A conflict in a function both units changed, a test that fails only in CI      |
| `high`     | Several units or repositories, data, security, concurrency, or a second attempt after a fix or result that failed | A base branch broken by two merges, a flaky test with a race, a migration      |

Go one tier up for a second attempt at the same cause, and when the unit it blocks has dependents waiting. Log the rating as a `low`-risk decision with its reason.

## Triage of a Found Bug

A child raises a bug outside its unit with `queue add --kind bug`, and the `queue` event wakes this session. Decide on its impact alone:

- **Fix now** when it blocks a unit (the item has `--blocks`, or a unit cannot finish without it), breaks the base branch (`main` fails to build or test), or loses data (deletes, corrupts or leaks user data). `unit add <fix-id> --kind fix --blocks <units> --brief "<the bug, its evidence, what done means>"`, rated as above. A security finding that is critical is never deferred and never decided on a default: ask the owner
- **Defer** everything else: `queue defer <AO-n> --reason "<why it can wait: what it affects, how often, the workaround>"`. The item keeps its title, detail and evidence: check that a later reader can act on it without this run (the file and line or the failing command, the input that shows it, the unit that saw it). When the evidence is thin, add it with `queue add` under the same title before deferring

Ideas, risks and research items follow the same rule: act now only when a unit depends on them. Log each triage as a decision (`low` for a deferral of a minor bug, `medium` when a reviewer could disagree, `high` when deferring anything that touches data or security).

## Important or Routine

`decide --importance <kind>` sends a choice to the owner or applies it, from the autonomy level of the run. The kind is this session's call. A choice is important when the owner would want to know before it ships; it is routine when any competent reviewer would make it the same way and it is easy to change later.

| Kind               | Important when                                                                           | Important example                                                                  | Routine example                                                        |
| ------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `scope`            | Work is added, dropped or moved out of the epic, or a milestone is split or merged       | Drop the CSV export of the bakery's order history, which a criterion asked for     | Move a helper the next milestone also needs into this milestone        |
| `product`          | Users would notice: behavior, wording they read, defaults, pricing, layout               | Round delivery fees up to the next dollar, or show cents                           | Name an internal enum `OrderState` or `OrderStatus`                    |
| `irreversible`     | It cannot be undone by a revert: a data migration, a public API, a published package     | Rename the `qty` field of the public orders API to `quantity`                      | Rename a private function with no caller outside its module            |
| `repeated-failure` | A unit used up its recoveries, and retrying or dropping it changes what the run delivers | The payments milestone failed verification three times on the same sandbox timeout | A flaky lint step passed on its second recovery: no decision is needed |

A choice that fits none of the four is `routine`: `decide --importance routine` applies the default at every level except `ask-all`. When in doubt between routine and important, take important: at `ask-important` it costs one question and no wait.

Some choices are never decided on a default, at any level: `owner-gate` (an owner gate of the epic), `critical-security`, `force-push` (outside a task branch), `branch-rule` (a bypass) and `owner-only` (billing, a login, a secret, a merge the owner keeps). `decide` answers `ask-and-wait` for them.

## Deferred Items at the End of the Run

`outcome` lists the deferred and open queue items. The summary and the final report list each deferred item with its ID, title and reason (see the summary step of the skill). None of them is started in this run, and none is started later without a request from the owner: a deferred bug is a record, not a task. An owner who wants one fixed asks for it, and it starts as a new request.
