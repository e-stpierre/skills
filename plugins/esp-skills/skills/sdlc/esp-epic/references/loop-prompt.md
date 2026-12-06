# Loop Prompt

The loop prompt drives an outer ralph loop through the epic: every iteration is a fresh top-level session that finds the next milestone, prepares its branch and hands the whole delivery to the esp-ship skill, from the first task to the merged pull request. State lives on GitHub and in one fixed esp-ship run directory per milestone, so a cut iteration (a timeout, a usage limit, a crash) is resumed by the next one.

The loop runner is agentic-forge's `ralph-loop` workflow (`af run ralph-loop`), which ends the loop on a completion promise. The index also passes the checks of [loop-plan.md](../../../../references/loop-plan.md), so the esp-ralph skill can run the same epic from the index instead (its `ship` preset builds its own prompt).

## Filling Rules

- Fill every `{{slot}}` and keep every other line as written, adapted only where the epic has no such case (no other repository, no adopted pull request). The written prompt holds no `{{`
- Write the index and plan paths relative to the repository root, with the repository's own separators, and the run directory root as an absolute path
- When the repository's task documents carry frontmatter (as its `docs` conventions or the existing plans show), give the prompt the same frontmatter, with the type the repository uses for prompts
- Name skills as the session that runs the loop invokes them: with the plugin namespace in Claude Code (`esp-skills:esp-ship`)
- The run directory of milestone `<NN>` is `<runs-root>/<epic-slug>-<NN>`, where `<runs-root>` is `runs.root` of the config resolved to an absolute path

## Slots

- **`{{title}}`**: the epic title
- **`{{repo_path}}`**: the repository root, as an absolute path
- **`{{index_path}}`**: the index, relative to the repository root
- **`{{max_iterations}}`**: the number of milestones not done, plus about a quarter for resumed iterations, at least `5`
- **`{{runs_root}}`**: `runs.root` as an absolute path
- **`{{epic_slug}}`**: the slug of the epic folder, without its date
- **`{{ship_flags}}`**: the esp-ship options settled in the question rounds (see Loop Settings in SKILL.md), long names, without `--branch` and `--run-dir`
- **`{{gates}}`**: the push gate esp-ship runs (`ship.final_gates` or the repository's `.esp-skills/config.json`), and what CI runs on the pull request
- **`{{queue}}`**: where a blocked milestone is recorded: the repository's existing ask-human document when it has one, else the index's `## Open Questions` section
- **`{{conventions}}`**: the mandatory skills and rules of the repository's `AGENTS.md` or `CLAUDE.md` that bind the orchestrating session itself (docs skills before a document edit, the markdown skill), as a short list
- **`{{other_repositories}}`**: only when a milestone works in another checkout: its path, its own branch and pull request, and what blocks on it. Delete the section otherwise

## Template

````markdown
<!--
Run with agentic-forge's ralph-loop workflow, from {{repo_path}}. One iteration ships one whole milestone: esp-ship builds every task of the milestone plan, opens the pull request, answers the reviews, and merges it. Re-run the same command to continue: the loop resumes from the state on GitHub and in the esp-ship run directories.

af run ralph-loop --var "max_iterations={{max_iterations}}" --var "completion_promise=COMPLETED" --var "task=Read <path of this prompt> (relative to the repository root) in full and follow it."
-->

# Ralph Loop: Ship One {{title}} Milestone

**Index**: `{{index_path}}`

You run inside a ralph loop. Every iteration is a fresh session with no memory of the previous ones. **The scope of one iteration is one full milestone**: one numbered plan document of the index, delivered as one merged pull request. You do not build tasks yourself. You find the milestone, prepare its branch, and hand the whole delivery to the `esp-skills:esp-ship` skill, which builds each task with its own subagents, opens the pull request, waits for the reviews, fixes them, and merges. Then you stop.

In the rest of this prompt, "the index" means the file named above, and "the plan" means the milestone plan this iteration ships, both relative to the repository root.

## Required Reading

Read only what you need to orchestrate; the esp-ship builders read the plan, its required reading, and the code themselves.

1. **The index**: its `## Milestones` checklist (the order and the dependencies), its working rules, and its build rules.
2. **The plan's header**: its title and the branch it names.

## Find the Milestone

Run `git fetch origin --prune` first. Walk the index's `## Milestones` checklist on `origin/main` in order. For each row, read the branch its plan names and run `gh pr list --head <branch> --state all --json number,state,url`. Stop at the first row whose action is not "next row".

Each milestone has a fixed esp-ship run directory: `{{runs_root}}/{{epic_slug}}-<NN>`, where `<NN>` is the plan's number prefix.

| Pull request of the plan's branch | Condition                                           | Action                                            |
| --------------------------------- | --------------------------------------------------- | ------------------------------------------------- |
| merged                            | none                                                | next row                                          |
| any but merged                    | an open `Merge blocked` entry names it in {{queue}} | end the loop (see [Loop Signals](#loop-signals))  |
| open or none                      | the run directory holds a `ship.json`               | [Resume the Milestone](#resume-the-milestone)     |
| open                              | no `ship.json` in the run directory                 | [Adopt the Pull Request](#adopt-the-pull-request) |
| none                              | no `ship.json` in the run directory                 | [Start the Milestone](#start-the-milestone)       |

When every row has a merged pull request, the epic is complete (see [Loop Signals](#loop-signals)). A milestone starts only once the pull request of every milestone it depends on is merged; milestones run in checklist order.

## Start the Milestone

1. **Start from the latest `main`**: `git checkout main`, then `git pull origin main`, with a clean working tree. Confirm that `main` holds the index; if it does not, the epic has not started, so end the loop (see [Loop Signals](#loop-signals)).
2. **Create the branch** with the `esp-skills:esp-branch` skill, under the exact name the plan gives, from `origin/main`. If the branch already exists (an earlier iteration stopped before esp-ship started), check it out instead, and skip step 3 when its marking commit is already there.
3. **Mark the milestone complete on its branch**, in one commit made with the `esp-skills:esp-commit` skill: tick its row in the index's `## Milestones` (and set the plan's frontmatter `status` to `completed` when it has one). The commit reaches `main` only with the merge, so `main` shows the milestone complete exactly when its pull request merges. Do not push: esp-ship pushes the branch.
4. **Ship it**: run the `esp-skills:esp-ship` skill, in the foreground, with the plan path and `--branch <the plan's branch> --run-dir <run directory> {{ship_flags}}`. esp-ship imports the plan's task list (one verified commit per task) and runs the push gate: {{gates}}.
5. Go to [After esp-ship](#after-esp-ship).

## Resume the Milestone

An earlier iteration started esp-ship and was interrupted, or esp-ship stopped. Check out the plan's branch, then run the `esp-skills:esp-ship` skill with `--resume --run-dir <run directory>` and no other argument. Go to [After esp-ship](#after-esp-ship).

If the run already ended `halted`, `awaiting-human`, or `failed` and no `Merge blocked` entry names it yet, do not resume: follow [Milestone Blocked](#milestone-blocked).

## Adopt the Pull Request

The pull request exists but no esp-ship run does, for example after the owner fixed and reopened it by hand. Run the `esp-skills:esp-ship` skill with `--pr <url> --run-dir <run directory>` and the review options of step 4. Go to [After esp-ship](#after-esp-ship).

## After esp-ship

Read the `Status:` line of the esp-ship reply and the outcome in its report.

- **Merged**: check out `main` and pull it. Stop the iteration. Output the completion signal only if this was the last milestone of the index.
- **Paused** (esp-ship's session budget): stop the iteration without the signal; the next one resumes the run.
- **Anything else** (`awaiting-human`, `halted`, `failed`, or a pull request left open): follow [Milestone Blocked](#milestone-blocked).

### Milestone Blocked

A blocked milestone stops the loop: the next milestone never starts before this one is merged.

1. On the plan's branch, add an entry to {{queue}}, titled `Merge blocked: <PR URL or plan title>`. State the milestone by title, the esp-ship status and its reason, the run directory, the pull request if one exists, and what the owner must do: fix the cause, then re-run the loop, which resumes the run.
2. Commit it with `esp-skills:esp-commit` and push it to the plan's branch with `git push -u origin <branch>`.
3. End the loop (see [Loop Signals](#loop-signals)).

## Other Repositories

{{other_repositories}}

## Rules

- **One milestone per iteration**, delivered by esp-ship. Never implement a task, open a pull request, answer a review, or merge by hand: esp-ship does each of them.
- **Never commit or push to `main`**, never force-push (esp-ship's own `--force-with-lease` after a rebase is the only exception), and never merge with `--admin`, a disabled rule, or a dismissed review.
- **Never edit a plan's tasks or decisions** to get past a failure: a blocked milestone goes to the owner.
- **Test runs stay light**: the index's build rules bind you, esp-ship, and every builder.
  {{conventions}}

## Loop Signals

End the loop (completion) only when:

- every milestone of the index has a merged pull request;
- `main` does not hold the index yet;
- a milestone is blocked and recorded (see [Milestone Blocked](#milestone-blocked)), or an open `Merge blocked` entry already names the current milestone.

To end the loop, output:

```json
{ "ralph_complete": true, "promise": "COMPLETED" }
```

Never output it after merging a milestone that is not the last.
````
