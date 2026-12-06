---
name: esp-epic
description: Epic plan for a ralph loop that ships one pull request per iteration with esp-ship, as an index, one plan per pull request and the loop prompt. Use to plan work that spans several pull requests, or to update or realign an existing epic plan.
argument-hint: "[-s|--skip-review] [-R|--runner <runner>] [-e|--epic <path>] [-o|--output <dir>] [context]"
---

# ESP Epic

## Overview

Plan a body of work too large for one pull request as an epic: an index with the owner decisions, the order and the rules every milestone follows, one plan document per milestone (one pull request each, with a task list esp-ship imports as is), and the loop prompt that ships the milestones one per iteration through the esp-ship skill, for the esp-ralph skill or agentic-forge's ralph loop. This session orchestrates: explorer subagents gather the context, question rounds align the plan with the user, this session writes every document, and a reviewer subagent checks the result before a last round of questions.

`inputs -> explore -> question rounds -> outline -> write index, plans, prompt -> validate -> [review -> question rounds] -> report`

## Arguments

### Definitions

- **`[-s|--skip-review]`** (optional): Skip the review step: the skill ends after the validation of the written documents.
- **`[-R|--runner <runner>]`** (optional): The loop runner the prompt is written for: `esp-ralph` (launched with the esp-ralph skill, steered from its session) or `af` (agentic-forge's `ralph-loop` workflow). Defaults to `esp-ralph`. With `--epic`, defaults to the runner of the existing prompt.
- **`[-e|--epic <path>]`** (optional): An existing epic index to update or realign: `[context]` is then the change (new findings, new decisions, a new milestone), and done milestones stay as they are (see Updating an Epic).
- **`[-o|--output <dir>]`** (optional): Folder of a new epic, relative to the repository root. Defaults to a `<YYYY-MM-DD>_<slug>/` folder beside the repository's existing task folders, confirmed in the first question round (see Output Folder). Ignored with `--epic`: the index's folder is used.
- **`[context]`** (required unless `--epic`): The request: free text, one or more paths to documents (a review report, a design document, an analysis, a task list), an issue URL or `#<number>`, or a mix of these.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the structure of the index and the milestone plans and the checks they pass, see [loop-plan.md](../../../references/loop-plan.md), with an [example index](../../../references/examples/loop-plan-index.md) and an [example milestone](../../../references/examples/loop-plan-milestone.md): read them in step 7
- For the explorer focuses and the brief, see [explore.md](references/explore.md): read it in step 4
- For the loop prompt template, its slots and its filling rules, see [loop-prompt.md](references/loop-prompt.md): read it in step 8
- For the reviewer brief and how to act on its findings, see [review.md](references/review.md): read it in step 10
- For the classes A-Fix, B-Decide and B-Scope, see [decision-policy.md](../../../references/decision-policy.md): read it before the first question round
- For the explorer model, see [model-selection.md](../../../references/model-selection.md): read it when `defaults.models.explorer` is not set

## Core Principles

- This session orchestrates and writes: explorers and the reviewer return reports, and only this session edits the epic documents
- Every milestone plan is self-contained: an agent that reads only the index and that plan, with the files it cites, can ship it. Each task carries its evidence (paths, findings, decisions) and its acceptance criteria
- One milestone is one pull request, shipped by one esp-ship run: its tasks fit esp-ship's milestone budget, and its task list passes `plan.mjs import` as written
- The owner decides scope and direction: ask what only the owner can settle, decide the rest with the recommended option, and record every answer as an owner decision in the index
- Follow the repository's conventions for task documents (folder, naming, frontmatter, the docs skill and the markdown skill it requires) and the esp-markdown skill for every document
- Run every script as a shell command. Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`plan.mjs`) is the plugin's script, `../../../scripts/<name>` from this directory

## Skill-Specific Guidelines

### Terms

- **Epic**: one folder: the index, the milestone plans and the loop prompt
- **Milestone**: one plan of the epic, shipped as one pull request by one esp-ship run, in one loop iteration
- **Task**: one `T<n>` package of a milestone plan, built by one esp-ship builder subagent as one verified commit (esp-ship imports each task as one step of its own plan, which its scripts call a milestone)

The milestone plans hold no loop or git instructions: the loop prompt owns the flow, from the branch to the merge.

### Configuration

Read these once at the start, from the repository the epic plans (`--project-dir <repo-root>`):

```bash
node "../../../scripts/config.mjs" get defaults --project-dir <repo-root>
node "../../../scripts/config.mjs" get ship --project-dir <repo-root>
node "../../../scripts/config.mjs" get fix-review --project-dir <repo-root>
node "../../../scripts/config.mjs" get runs.root --project-dir <repo-root>
node "../../../scripts/config.mjs" get pr.base --project-dir <repo-root>
```

If a command exits with code 1 (invalid config), report its error and stop. If it cannot run at all (no `node`), stop: the validation needs the scripts.

- `ship.budgets.orchestrated.max_milestones` (default `12`): most tasks in one milestone plan, since esp-ship builds each task as one of its milestones and halts past this number
- `ship.review_mode`, `ship.merge_policy`, `fix-review.max_rounds`, `fix-review.wait.default_reviewers`: the defaults of the loop settings
- `runs.root` (default `~/.esp-skills/runs`): the root of the fixed esp-ship run directory of each milestone
- `pr.base` (default `null`: the repository's default branch): the branch every milestone starts from and merges into
- `defaults.models.explorer` (default the `low` tier): model and effort of each explorer
- `defaults.language` (default `en-US`): language of the documents

### Question Rounds

Ask the user, with the session's question tool if it has one, otherwise in plain text. Each question names its subject so it stands on its own, gives the recommended option first, marked as recommended, and one to three alternatives with their trade-off.

- In Claude Code, the question tool takes up to four questions per call: batch related questions in one call, and make several calls for a longer round.
- **What to ask**: B-Scope and B-Decide points only (see decision-policy.md): scope, direction, the split and order of milestones, conflicts between the request and the code, problems the explorers found, and improvements worth proposing. Decide A-Fix points yourself
- **How many**: as many as the request leaves open. A clear request gets no question at all; an unclear one may take several rounds and twenty or more questions. Each round follows from the answers of the last
- **Done**: when no open point would change a plan. Every answer becomes an owner decision in the index, dated
- **Non-interactive session**: ask nothing. Take each recommended option, record it as an owner decision marked assumed, and list it under `## Open Questions` so the owner can revisit it before the loop starts

### Loop Settings

Settle these in the question rounds, recommending the repository's config values, and write them into the index's working rules and the loop prompt:

- **esp-ship options** of every milestone: the review mode (`--review`), the reviewers (`--reviewers`), the fix rounds (`--max-rounds`) and the merge policy (`--merge-policy`)
- **Test scope**: what a task's validation runs, and what only the push gate, CI or the owner runs
- **Blocked milestones**: the queue they go to, the repository's ask-human document when it has one, else the index's `## Open Questions`

### Output Folder

A new epic gets a folder of its own: `--output` when given; else, when the repository already holds epic or task folders (an `00_*.md` index, a `tasks` folder named in `AGENTS.md` or `CLAUDE.md`), a new `<YYYY-MM-DD>_<slug>/` folder beside them; else `docs/tasks/<YYYY-MM-DD>_<slug>/`. Without `--output`, confirm the path in the first question round. The folder holds:

- `00_<slug>.md`: the index
- `<NN>_<milestone-slug>.md`: one plan per milestone, numbered in checklist order from `01`
- `prompt-<slug>-loop.md`: the loop prompt
- The source documents the epic closes, when the user wants them kept beside it

### Updating an Epic

With `--epic`, read the index and every plan it links, and find the state of each milestone (the explorer of the epic state, see explore.md):

- **Done** (its pull request merged): never edited. The checklist alone does not tell: the loop ticks a row on the milestone branch before esp-ship runs, so only a row checked on `origin/<base>` means merged
- **In flight** (an open pull request, or a ship run in its run directory): edited only when the user agrees in a question round
- **Remaining**: realigned with the change, the new decisions and the code as it is now
- **New milestones**: take the next free number, or a letter suffix (`08b`) to insert one between two existing ones, so the branches and run directories of the others stay stable
- **Decisions**: appended with their date; a decision that replaces an earlier one says so, and the earlier one stays

Update the loop prompt when a setting changed, and its `max_iterations` for the milestones left. A prompt that predates this skill is rewritten from the template, keeping its repository rules.

## Instructions

1. **Parse arguments**: read each option by its short or long name (`-s` or `--skip-review`, `-R` or `--runner`, `-e` or `--epic`, `-o` or `--output`; `--output=<dir>` works too) and the trailing `[context]`. A runner other than `esp-ralph` or `af`, no `[context]` without `--epic`, or an `--epic` path that does not exist, is a usage error: report it and stop. Done when the mode (new or update) and the request are known.
2. **Load configuration** (see Configuration), with `<repo-root>` the git root of the current directory. Done when every read succeeded.
3. **Read the inputs**: every document path of `[context]` in full, an issue with `gh issue view`, and with `--epic` the index and every plan it links. Read the repository's `AGENTS.md` and `CLAUDE.md`. Done when every input is read and the areas the epic touches are named.
4. **Gather context**: pick the focuses (see [explore.md](references/explore.md)) and delegate each to a read-only explorer subagent with a fresh context window, briefed as explore.md shows, with the model and effort of the `explorer` role, in parallel when the harness supports it, otherwise one after another. Without subagents, cover the same focuses in this session.
   - In Claude Code, use the built-in `Explore` agent type with the `explorer` model.
   - Done when every focus has reported, and each fact the plans need has a path or a source.
5. **Align with the user**: run question rounds (see Question Rounds) on the open points of the inputs and the explorer reports, the output folder (see Output Folder) and the loop settings (see Loop Settings). Done when no open point would change a plan, or every one is recorded as assumed in a non-interactive session.
6. **Outline**: split the work into milestones: one pull request each, in one area of the code, with at most `max_milestones` tasks (about eight is the target), ordered so each one leaves the project working, with real dependencies only. Put shared groundwork in an early milestone. Present the outline (number, title, branch, dependencies, task count) and ask the user to approve or adjust it, unless the request already fixed the split. Done when the outline is approved or fixed by the request.
7. **Write the index and the plans**: read [loop-plan.md](../../../references/loop-plan.md) and its two examples, and the earlier epics of the repository when the conventions explorer found any. Write the index (goal and sources, how the folder is organized, working a milestone with the loop settings, branches and pull requests, the milestones checklist with the order rules and a dependency graph when it branches, owner decisions, deferred items, verified facts with their date, open questions, references), then one plan per milestone (branch, end state, required reading, technical decisions, the task checklist, one section per task with every field loop-plan.md lists). Each `**Validation**` line follows the test scope. Done when every milestone of the outline has its plan, and every finding or requirement of the sources is covered by a task, deferred in the index, or decided against.
8. **Write the loop prompt**: read [loop-prompt.md](references/loop-prompt.md) and fill its template into `prompt-<slug>-loop.md`, with the blocks of the runner (`--runner`). Done when it holds no `{{` and every slot has content.
9. **Validate**: run the Checks of loop-plan.md on the index and every plan not done, and fix each plan until its import (check 3) prints `valid: true` with at most `max_milestones` milestones. Check that every relative link resolves. Done when every check passes on every plan.
10. **Review** (unless `--skip-review`): read [review.md](references/review.md) and delegate the review to one subagent with a fresh context window and the session model (pass no model), briefed as review.md shows, with `<plugin-root>` this skill's `../../..` resolved to an absolute path. Without subagents, run the brief in this session. Act on its findings as review.md says, with question rounds for the B points, then validate again (step 9).
    - In Claude Code, use the `general-purpose` agent type.
    - Done when every finding is applied, answered or rejected with a reason, and step 9 passes again.
11. **Report** (see Output Guidance). Done when the report names every written file and the next step.

## Output Guidance

A short report: the folder, the milestones, the decisions, what is left open, and how to start the loop.

```markdown
### Epic: Post follow-up (8 milestones)

**Folder**: `_docs/tasks/2026-12-06_post-follow-up/`

- `00_post-follow-up.md`: index, 15 owner decisions, 2 deferred items
- `01_reporting-and-tax-correctness.md` ... `08_platform-bff-auth.md`: 8 plans, 41 tasks, every import valid
- `prompt-post-follow-up-loop.md`: loop prompt for esp-ralph, 10 iterations

**Questions**: 3 rounds, 14 answered. **Review**: 9 findings, 6 fixed, 2 answered, 1 rejected (already covered by 03 T4)
**Open questions**: none

Next:

1. Review the folder, then merge it to `main`: the loop starts from the index on `main`
2. Start the loop with the command in the prompt's header: the esp-ralph skill with `--prompt` (or `af run ralph-loop` with `--runner af`)
```

For an update, list the milestones changed, added and left untouched instead of the full list, and the decisions added. In a non-interactive session, list each assumed decision under the open questions.
