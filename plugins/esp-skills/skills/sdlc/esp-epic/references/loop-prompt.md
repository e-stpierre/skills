# Loop Prompt

The loop prompt drives a ralph loop through the epic: every iteration is a fresh agent that finds the next milestone and hands its whole delivery to the esp-ship skill, from the first task to the merged pull request. State lives on GitHub and in one fixed esp-ship run directory per milestone, so the next iteration resumes a milestone that a cut iteration (a timeout, a usage limit, a crash) left unfinished. The prompt holds the flow once: the milestone plans carry no loop or git instructions.

Paths here are relative to this file's directory: resolve them to absolute paths before running a command.

## Runner

The orchestrator (the esp-orchestrate skill on the index) is the first choice to ship an epic. This prompt is the fallback, for a machine or a session where the orchestrator cannot run. Only one of the two runs on an epic at a time.

The prompt has no case for an owner gate (a checklist row with no plan document): when the index has one, the report says that the loop cannot pass it.

The prompt runs on agentic-forge's `ralph-loop` workflow (`af run ralph-loop`), which starts each iteration as a top-level `claude -p` session and ends the loop on a completion promise. A top-level session can spawn subagents, which esp-ship needs for its builders and verifiers. The esp-ralph skill is not a runner for an epic: its iterations are subagents of a workflow, which cannot spawn subagents, so esp-ship would build every task of a milestone in one context.

## Filling Rules

- Fill every `{{slot}}` and keep every other line as written, adapted only where the epic has no such case (no other repository). The written prompt holds no `{{`
- Write the index and plan paths relative to the repository root, and the run directory root as an absolute path
- When the repository's task documents carry frontmatter (as its docs conventions or the existing plans show), give the prompt the same frontmatter, with the type the repository uses for prompts
- Name skills as Claude Code invokes them, with the plugin namespace (`esp-skills:esp-ship`): the runner's sessions are Claude Code sessions
- Resolve `{{orchestrate_script}}` to an absolute path. The path of an installed plugin changes with its version, so the prompt tells the iteration to find `orchestrate.mjs` in the installed esp-skills plugin when that path is missing
- The run directory of milestone `<NN>` is `<runs-root>/<epic-slug>-<NN>`, where `<runs-root>` is `runs_root` from `runs.mjs root --project-dir <repo-root>`, an absolute path

## Slots

- **`{{title}}`**: the epic title
- **`{{repo_path}}`**: the repository root, as an absolute path
- **`{{prompt_path}}`**: this prompt, relative to the repository root
- **`{{index_path}}`**: the index, relative to the repository root
- **`{{max_iterations}}`**: the number of milestones not done, plus about a quarter for resumed iterations, at least `5`
- **`{{runs_root}}`**: `runs_root` from `runs.mjs root --project-dir <repo-root>`
- **`{{epic_slug}}`**: the slug of the epic folder, without its date
- **`{{orchestrate_script}}`**: the absolute path of the plugin's `orchestrate.mjs`, resolved from `../../../../scripts/orchestrate.mjs` at fill time (the prompt runs in a session that has no skill directory)
- **`{{base}}`**: the branch every milestone starts from and merges into (`pr.base`, else the default branch)
- **`{{ship_flags}}`**: the esp-ship options settled in the question rounds (see Loop Settings in SKILL.md), long names, without `--branch` and `--run-dir`
- **`{{gates}}`**: the push gate esp-ship runs (the repository's `.esp-skills/config.json` or the gates esp-ship finds), and what CI runs on the pull request
- **`{{queue}}`**: where a blocked milestone is recorded: the repository's existing ask-human document when it has one, else the epic's questions document (`questions-<slug>.md`, see requirement-docs.md)
- **`{{conventions}}`**: the rules of the repository's `AGENTS.md` or `CLAUDE.md` that bind the orchestrating agent itself (a docs skill before a document edit, the markdown skill), one bullet each
- **`{{other_repositories}}`**: only when a milestone works in another checkout: its path, its own branch and pull request, and what blocks on it. Delete the section otherwise

## Template

````text
<!--
Fallback runner: the first choice is the esp-orchestrate skill on {{index_path}}. Never run both at the same time.

Run from {{repo_path}} with agentic-forge's ralph-loop workflow. One iteration ships one whole milestone through esp-ship, from its branch to its merged pull request. Re-run the same command to continue: the loop resumes from the state on GitHub and in the esp-ship run directories.

af run ralph-loop --var "max_iterations={{max_iterations}}" --var "completion_promise=COMPLETED" --var "task=Read {{prompt_path}} (relative to the repository root) in full and follow it."
-->

# Ralph Loop: Ship One {{title}} Milestone

**Index**: `{{index_path}}`

Every iteration is a fresh session with no memory of the previous ones. **The scope of one iteration is one milestone**: one numbered plan of the index, delivered as one merged pull request. You do not build tasks yourself. You find the milestone, mark it on its branch, and hand the delivery to the `esp-skills:esp-ship` skill, which builds each task in its own subagent and commit, opens the pull request, answers the reviews, and merges. Then you stop.

In the rest of this prompt, "the index" means the file named above, and "the plan" means the milestone plan this iteration ships, both relative to the repository root.

## Required Reading

Read only what you need to orchestrate; the esp-ship builders read the plan, its required reading, and the code themselves.

1. **The index**: its `## Milestones` checklist (the order and the dependencies), its working rules, and its build rules.
2. **The plan's header**: its title and the branch it names.

The design and the questions document beside the index are for esp-ship's builders and for the owner: read them only to record or resolve a blocked milestone.

## Check the Epic Lock

Before anything else, in every iteration, run from the repository root:

```bash
node "{{orchestrate_script}}" lock --epic {{index_path}}
```

When that path does not exist, find `orchestrate.mjs` in the newest installed version of the esp-skills plugin (its `scripts/` folder) and use it. Never skip the check.

The command prints JSON. Go on only when it exits 0 with `held` `false` (also for a `stale` lock, whose session is gone). Any other result ends the loop with a one-line note (see [Loop Signals](#loop-signals)):

- **Held** (exit 1 with `held` `true`): an orchestrator holds the epic, or the session list cannot be read (`reason` says why). The note names the `session_id` and the `run_dir`, with the `reason` when there is one
- **Not checked** (no script found, another exit code, no JSON, or a script that does not know `lock --epic`): the note says the lock could not be checked, with the error

Never work the epic beside an orchestrator.

## Find the Milestone

Run `git fetch origin --prune` first. When `origin/{{base}}` does not hold the index, the epic has not started: end the loop (see [Loop Signals](#loop-signals)). Walk the index's `## Milestones` checklist on `origin/{{base}}` in order. For each row, read the branch its plan names and run `gh pr list --head <branch> --state all --json number,state,url`. Stop at the first row whose action is not "next row".

Each milestone has a fixed esp-ship run directory: `{{runs_root}}/{{epic_slug}}-<NN>`, where `<NN>` is the plan's number prefix. A `Merge blocked` entry lives on the plan's branch (see [Milestone Blocked](#milestone-blocked)): read {{queue}} from `origin/<branch>` when that branch exists.

| Pull request of the plan's branch | Condition                                            | Action                                            |
| --------------------------------- | ---------------------------------------------------- | ------------------------------------------------- |
| merged                            | none                                                 | next row                                          |
| any but merged                    | an open `Merge blocked` entry on its branch names it | end the loop (see [Loop Signals](#loop-signals))  |
| open or none                      | the run directory holds a `ship.json`                | [Resume the Milestone](#resume-the-milestone)     |
| open                              | no `ship.json` in the run directory                  | [Adopt the Pull Request](#adopt-the-pull-request) |
| none                              | no `ship.json` in the run directory                  | [Start the Milestone](#start-the-milestone)       |

When every row has a merged pull request, the epic is complete (see [Loop Signals](#loop-signals)). A milestone starts only once every milestone before it in the checklist is merged.

## Start the Milestone

1. **Branch from the latest `{{base}}`**: with a clean working tree, create the plan's branch from it: `git switch --create <branch> --no-track origin/{{base}}`. When the branch already exists (an earlier iteration stopped before esp-ship started), switch to it, and skip step 2 when its marking commit is already there.
2. **Mark the milestone on its branch**, in one commit made with the `esp-skills:esp-commit` skill: tick its row in the index's `## Milestones` (and set the plan's frontmatter `status` to `completed` when it has one). The commit reaches `{{base}}` only with the merge, so `{{base}}` shows the milestone done exactly when its pull request merges. Do not push: esp-ship pushes the branch.
3. **Ship it**: run the `esp-skills:esp-ship` skill, in the foreground, on the plan path with `--branch <the plan's branch> --run-dir <run directory> {{ship_flags}}`. esp-ship imports the plan's task list, builds one verified commit per task, and runs the push gate: {{gates}}.
4. Go to [After esp-ship](#after-esp-ship).

## Resume the Milestone

An earlier iteration started esp-ship and was cut, esp-ship paused, or the owner resolved a blocked milestone.

1. Read the run's `ship.json`. When its `halt` is set or its `stop.status` is `failed` or `awaiting-human`, the run resumes only on a resolved `Merge blocked` entry on the branch that names the milestone (the owner fixed the cause or answered). With no such entry, follow [Milestone Blocked](#milestone-blocked) instead. With one, remove it from {{queue}} in a commit on the plan's branch, made with the `esp-skills:esp-commit` skill: the queue holds only open entries.
2. Run the `esp-skills:esp-ship` skill with `--resume --run-dir <run directory>` and no other argument: it returns to the branch it recorded and retries what stopped the run.
3. Go to [After esp-ship](#after-esp-ship).

## Adopt the Pull Request

The pull request exists but no esp-ship run does, for example after the owner fixed and reopened it by hand. Run the `esp-skills:esp-ship` skill with `--pr <url> --run-dir <run directory>` and the review options of the start. Go to [After esp-ship](#after-esp-ship).

## After esp-ship

Read the `Status:` line of the esp-ship reply and the outcome in its report.

- **Merged**: esp-ship switched back to `{{base}}`; pull it, then end the iteration (see [Loop Signals](#loop-signals)).
- **Paused** (esp-ship's session budget): end the iteration; the next one resumes the run.
- **Anything else** (`awaiting-human`, `halted`, `failed`, or a pull request left open): follow [Milestone Blocked](#milestone-blocked).

### Milestone Blocked

A blocked milestone stops the loop: the next milestone never starts before this one is merged.

1. On the plan's branch, add an entry to {{queue}}, titled `Merge blocked: <PR URL or plan title>`. State the milestone by title, the esp-ship status and its reason, the run directory, the pull request if one exists, and what the owner must do: fix the cause (answer an `awaiting-human` question; for a `halted` or `failed` run, fix what failed on the branch), mark this entry resolved on the branch, then relaunch the loop: the next iteration resumes the run, which retries the blocked step.
2. Commit it with `esp-skills:esp-commit` and push it to the plan's branch with `git push -u origin <branch>`.
3. End the loop (see [Loop Signals](#loop-signals)).

## Other Repositories

{{other_repositories}}

## Rules

- **One milestone per iteration**, delivered by esp-ship. Never implement a task, open a pull request, answer a review, or merge by hand: esp-ship does each of them, its merge included.
- **Never commit or push to `{{base}}`**, never force-push (esp-ship's own `--force-with-lease`, in a repository that lands pull requests by rebase, is the only exception), and never merge with `--admin`, a disabled rule, or a dismissed review.
- **Never edit a plan's tasks or decisions** to get past a failure: a blocked milestone goes to the owner.
- **Test runs stay light**: the index's build rules bind you, esp-ship, and every builder.
{{conventions}}

## Loop Signals

Stop the iteration without a signal after a merged milestone that is not the last, or when esp-ship paused on its session budget. End the loop only when every milestone of the index has a merged pull request, when `{{base}}` does not hold the index yet, when an orchestrator holds the epic or its lock could not be checked (see [Check the Epic Lock](#check-the-epic-lock): write the one-line note before the signal), or when a milestone is blocked and recorded (see [Milestone Blocked](#milestone-blocked)), or an open `Merge blocked` entry already names the current milestone. To end the loop, output:

```json
{ "ralph_complete": true, "promise": "COMPLETED" }
```
````
