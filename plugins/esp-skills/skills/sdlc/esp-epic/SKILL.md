---
name: esp-epic
description: Technical design and epic plan, one pull request per milestone, for esp-orchestrate to ship (or a ralph loop as the fallback). Use to design and plan work that spans several pull requests, from a PRD or a request, or to update an existing epic.
argument-hint: "[-s|--skip-review] [-D|--design-only] [-e|--epic <path>] [-o|--output <dir>] [context]"
---

# ESP Epic

## Overview

Design and plan a body of work too large for one pull request as an epic: a technical design with the architecture and the technical decisions, an index with the order, the parallel work and the rules every milestone follows, one plan document per milestone (one pull request each, with a task list esp-ship imports as is), and a loop prompt. The epic is written for the esp-orchestrate skill first, which reads the index as is and ships each milestone in its own session. The loop prompt is the fallback runner: agentic-forge's ralph loop ships one milestone per iteration (see [loop-prompt.md](references/loop-prompt.md)). It starts from a PRD written by the esp-prd skill, a design, or any request. Explorer subagents gather the context, question rounds settle the technical calls and the split with the user, and a reviewer subagent checks the written documents before a last round of questions.

`inputs -> explore -> question rounds -> design -> [design only: review -> report] -> outline -> write index, plans, prompt -> validate -> [review -> question rounds] -> report`

## Arguments

### Definitions

- **`[-s|--skip-review]`** (optional): Skip the review step: the skill ends after the validation of the written documents.
- **`[-D|--design-only]`** (optional): Write the design and its questions document, review them, and stop before the outline: no index, plans or prompt. A later run with the design as `[context]` writes the plan from it.
- **`[-e|--epic <path>]`** (optional): An existing epic index to update or realign: `[context]` is then the change (new findings, new decisions, a new milestone, a changed PRD), and done milestones stay as they are (see Updating an Epic).
- **`[-o|--output <dir>]`** (optional): Folder of a new epic, relative to the repository root. Defaults to the folder of the PRD or design given as `[context]`, else a `<YYYY-MM-DD>_<slug>/` folder beside the repository's existing task folders, confirmed in the first question round (see Output Folder). Ignored with `--epic`: the index's folder is used.
- **`[context]`** (required unless `--epic`): The request: a PRD (`prd-<slug>.md`), a design from an earlier `--design-only` run, free text, one or more paths to other documents (a review report, an analysis, a task list), an issue URL or `#<number>`, or a mix of these.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the folder, the IDs, the decision entries and the questions document, see [requirement-docs.md](../../../references/requirement-docs.md): read it in step 3
- For how to ask, leave a question open and record the answers, see [question-rounds.md](../../../references/question-rounds.md): read it before the first question round
- For the classes A-Fix, B-Decide and B-Scope, see [decision-policy.md](../../../references/decision-policy.md): read it before the first question round
- For the explorer focuses and the brief, see [explore.md](references/explore.md): read it in step 4
- For the design sections and template, see [design-template.md](references/design-template.md): read it in step 6
- For the structure of the index and the milestone plans and the checks they pass, see [loop-plan.md](../../../references/loop-plan.md), with an [example index](../../../references/examples/loop-plan-index.md) and an [example milestone](../../../references/examples/loop-plan-milestone.md): read them in step 8
- For the loop prompt template, its slots and its filling rules, see [loop-prompt.md](references/loop-prompt.md): read it in step 9
- For the reviewer brief and how to act on its findings, see [review.md](references/review.md): read it in step 11
- For the explorer model, see [model-selection.md](../../../references/model-selection.md): read it when `defaults.models.explorer` is not set

## Core Principles

- This session orchestrates and writes: explorers and the reviewer return reports, and only this session edits the epic documents
- The epic is for the orchestrator first: an index its reader refuses is never delivered. It holds what is true of the work (dependencies, files, exclusive resources, owner gates); the autonomy and the number of children of a run stay in the configuration
- Parallel work is found, never forced, at two levels: the milestones of the epic (esp-orchestrate ships several at once) and the tasks of one milestone (esp-ship builds several at once). Never split work or drop a dependency to gain it, and keep the sequence when it is the simpler plan (see Parallel Analysis)
- The design holds the technical calls; the index holds the order and the rules of the milestones. A decision lives in one document (see Decisions in requirement-docs.md), and the index and the plans cite it by ID
- A PRD's product decisions are settled: build on them, and ask again only when the code contradicts one or makes it far more costly (see Conflicts in Question Rounds)
- Every milestone plan is self-contained: an agent that reads only the index and that plan, with the files it cites, can ship it. Each task carries its evidence (paths, findings, decisions) and its acceptance criteria
- One milestone with a plan is one pull request, shipped by one esp-ship run: its tasks fit esp-ship's milestone budget, and its task list passes `plan.mjs import` as written
- The owner decides scope and direction: ask what only the owner can settle, decide the rest with the recommended option. Open questions never block: the documents state what stays undecided, and the questions document holds every open question
- Follow the repository's conventions for task documents (folder, naming, frontmatter, the docs skill and the markdown skill it requires) and the esp-markdown skill for every document
- Run every script as a shell command. Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`plan.mjs`) is the plugin's script, `../../../scripts/<name>` from this directory

## Skill-Specific Guidelines

### Terms

- **Epic**: one folder: the design, the index, the milestone plans, the loop prompt, the questions document, and the PRD when there is one
- **Milestone**: one plan of the epic, shipped as one pull request by one esp-ship run
- **Owner gate**: a checklist row with no plan document, for what only the owner can do (an approval, a purchase, a login). The owner opens it by ticking it
- **Task**: one `T<n>` package of a milestone plan, built by one esp-ship builder subagent as one verified commit (esp-ship imports each task as one step of its own plan, which its scripts call a milestone)

The milestone plans hold no loop or git instructions: the runner (the orchestrator, or the loop prompt) owns the flow, from the branch to the merge.

### Configuration

Read these once at the start, from the repository the epic plans (`--project-dir <repo-root>`):

```bash
node "../../../scripts/config.mjs" get defaults --project-dir <repo-root>
node "../../../scripts/config.mjs" get ship --project-dir <repo-root>
node "../../../scripts/config.mjs" get fix-review --project-dir <repo-root>
node "../../../scripts/runs.mjs" root --project-dir <repo-root>
node "../../../scripts/config.mjs" get pr.base --project-dir <repo-root>
```

If a command exits with code 1 (invalid config), report its error and stop. If it cannot run at all (no `node`), stop: the validation needs the scripts.

- `ship.budgets.orchestrated.max_milestones` (default `12`): most tasks in one milestone plan, since esp-ship builds each task as one of its milestones and halts past this number
- `ship.review_mode`, `ship.merge_policy`, `fix-review.max_rounds`, `fix-review.wait.default_reviewers`: the defaults of the loop settings
- `runs_root` of `runs.mjs root` (`runs.root`, default `~/.esp-skills/{repo}/runs`, with the repository filled in): the absolute root of the fixed esp-ship run directory of each milestone
- `pr.base` (default `null`: the repository's default branch): the branch every milestone starts from and merges into
- `defaults.models.explorer` (default the `low` tier): model and effort of each explorer
- `defaults.language` (default `en-US`): language of the documents

### Question Rounds

Run them as [question-rounds.md](../../../references/question-rounds.md) says, for a technical reader. Cover what the inputs and the explorer reports leave open:

- **Technical calls**: the architecture, the data model, the external services and libraries, the migration and the rollout, each with the options the explorers found, their pros and cons, and the recommended one
- **The PRD's questions for engineering**: every open question of the questions document with `**For**: engineering`
- **Conflicts**: a PRD requirement or decision the code contradicts or makes far more costly, asked as B-Scope. A product answer becomes a `P<n>` decision appended to the PRD
- **The plan**: the output folder (see Output Folder), problems the explorers found, improvements worth proposing, and, unless `--design-only`, the split and order of milestones and the loop settings (see Loop Settings)
- **Repositories**: whether the work changes another repository (a shared library, a service), and which milestones do. For a library whose packages this repository uses: how it publishes, and whether to add its `release` configuration when it has none (see Several Repositories)
- **Exclusive resources**: what two milestones cannot use at the same time (the GPU, a fixed port, a shared database), and which milestones use it
- **Ignored files**: what the work needs in a new worktree that git does not track (`.env`, large assets, installed packages), and whether each is copied, linked or installed
- **Owner gates**: what only the owner can do, and the milestones that wait for it

An open question that a milestone depends on is settled before the first milestone starts when it can be. When it cannot, pick one with the owner: order the milestone last and let the run stop there, add a spike milestone that answers it, or build on an assumed decision that a question in the questions document asks the owner to confirm.

**Run by a `plan` child of an orchestrator run** (its brief names the run and gives a `queue add` command): ask nothing in this session and use no question tool, at any step (rounds, output folder, outline, review). Take each decision at the autonomy level the brief states, and send each open one to the queue with the brief's command, as a question with its options and the default you applied:

```bash
node <orchestrate.mjs of the brief> queue add --run-dir <run> --unit <unit> --kind question --title '<question, one line>' --detail '<evidence>' --choice '<option a>' --choice '<option b>' --recommended a --default a
```

Leave out `--blocks`: the work continues on the default, and the documents record it as an `assumed` decision (see Recording in question-rounds.md). Only a question with no safe default takes `--blocks <unit>`, and ends the work as the brief says.

### Parallel Analysis

Look at both levels while splitting the work, with the same test: two items can run together when neither needs the other's code, their files are disjoint, and they share no exclusive resource.

- **Milestones**: what each one needs to be merged first, and the resources it uses. The orchestrator ships up to `orchestrate.max_parallel` (default `3`) at once, each in its own worktree and pull request
- **Tasks of a milestone**: what each `T<n>` needs from another one. esp-ship builds up to `ship.max_parallel` (default `3`) at once, each on its own branch and worktree, and merges each into the milestone branch once it is verified
- **Keep the sequence** when running together would cost more than it saves: a shared file to split only for that, an interface to freeze before either side is written, tasks so small that a worktree takes longer than the work, or a merge where two changes meet in the same logic. State it as a `**Depends**` or `(needs ...)` with its reason
- **Shared groundwork first**: a type, a schema or a registry line that several items need goes in one early item when it is real work of its own, and the others depend on it
- **Two maps show the result**: `### Milestone Map` in the index and `### Task Map` in each plan, generated from `(needs ...)`, `**Depends**`, `**Files**` and the exclusive resources. A wrong map means a wrong field: fix the field, never the map

### Several Repositories

An epic can ship milestones in more than one repository. This one is its home: it holds the index and every plan, and the `## Repositories` section of the index lists the milestones of the others (see [loop-plan.md](../../../references/loop-plan.md)).

- **Explore each one**: a conventions explorer per repository, run in its checkout (`orchestrate.repos`, else a sibling folder). A repository with no checkout is a question for the user
- **Library milestones first**: each stays compatible with the version in use, and its last task adds the changeset. A milestone that uses the new version needs every library milestone it relies on (`needs`)
- **The release is not a milestone**: when the library's configuration has `release.branch` and `release.workflow`, the orchestrator publishes between the two. When it has none and the packages are published by a version pull request, propose the setting. Without it, an owner gate holds the milestones that need the new version
- **CI of the version pull request**: one opened with `GITHUB_TOKEN` waits for an approval each time, so the run would stop there. Name it to the user, with the fix (see Releasing a Library in the [plugin README](../../../README.md#releasing-a-library))
- **No loop prompt**: a ralph loop works in one repository. Skip step 9, and the report names the orchestrator only

### Loop Settings

Settle these in the question rounds, recommending the repository's config values, and write them into the index's working rules and the loop prompt. The autonomy and the number of children of an orchestrator run are not among them:

- **esp-ship options** of every milestone: the review mode (`--review`), the reviewers (`--reviewers`), the fix rounds (`--max-rounds`) and the merge policy (`--merge-policy`)
- **Test scope**: what a task's validation runs, and what only the push gate, CI or the owner runs. With `ship.gates_scope: ci`, CI runs everything but the heavy tests a task names with `(heavy)`: name one only when the task works on it or changes something important that only it covers
- **Blocked milestones**: the queue they go to, the repository's ask-human document when it has one, else the epic's questions document

### Output Folder

A new epic writes into the folder of the PRD or design given as `[context]`, beside it. Otherwise it gets a folder of its own (see Folder in requirement-docs.md): `--output` when given; else, when the repository already holds epic or task folders (an `00_*.md` index, a `tasks` folder named in `AGENTS.md` or `CLAUDE.md`), a new `<YYYY-MM-DD>_<slug>/` folder beside them; else `docs/tasks/<YYYY-MM-DD>_<slug>/`. Without `--output` or a PRD folder, confirm the path in the first question round. The folder holds:

- `design-<slug>.md`: the design
- `questions-<slug>.md`: the open questions, shared with the PRD when there is one
- `00_<slug>.md`: the index
- `<NN>_<milestone-slug>.md`: one plan per milestone, numbered in checklist order from `01`
- `prompt-<slug>-loop.md`: the loop prompt, the fallback runner
- `prd-<slug>.md` and the source documents the epic closes, when there are any and the user wants them kept beside it

### Updating an Epic

With `--epic`, read the index, every plan it links, the design, the questions document and the PRD of its folder, and find the state of each milestone (the explorer of the epic state, see explore.md):

- **Done** (its pull request merged): never edited. The checklist alone does not tell: the loop ticks a row on the milestone branch before esp-ship runs, so only a row checked on `origin/<base>` means merged
- **In flight** (an open pull request, or a ship run in its run directory): edited only when the user agrees in a question round
- **Remaining**: realigned with the change, the new decisions and the code as it is now
- **New milestones**: take the next free number, or a letter suffix (`08b`) to insert one between two existing ones, so the branches and run directories of the others stay stable
- **Decisions**: appended to the design (or the PRD for a product decision) with their date; a decision that replaces an earlier one supersedes it, and the earlier one stays
- **A changed PRD**: the requirements and product decisions added or superseded since the plans were written are covered by the remaining milestones, a new milestone, or a deferral

Update the loop prompt when a setting changed, and its `max_iterations` for the milestones left. A prompt that predates this skill, or one written for the esp-ralph skill, is rewritten from the template, keeping its repository rules. An epic without a design gets one, from the decisions of its index, when the change adds a technical decision.

## Instructions

1. **Parse arguments**: read each option by its short or long name (`-s` or `--skip-review`, `-D` or `--design-only`, `-e` or `--epic`, `-o` or `--output`; `--output=<dir>` works too) and the trailing `[context]`. No `[context]` without `--epic`, or an `--epic` path that does not exist, is a usage error: report it and stop. Done when the mode (new, design only, or update) and the request are known.
2. **Load configuration** (see Configuration), with `<repo-root>` the git root of the current directory. Done when every read succeeded.
3. **Read the inputs**: read [requirement-docs.md](../../../references/requirement-docs.md), every document path of `[context]` in full (a PRD or a design with the other documents of its folder, see Recognizing a Document), an issue with `gh issue view`, and with `--epic` the epic's documents (see Updating an Epic). Read the repository's `AGENTS.md` and `CLAUDE.md`. Done when every input is read and the areas the epic touches are named.
4. **Gather context**: pick the focuses (see [explore.md](references/explore.md)) and delegate each to a read-only explorer subagent with a fresh context window, briefed as explore.md shows, with the model and effort of the `explorer` role, in parallel when the harness supports it, otherwise one after another. A PRD's Context section and decisions go into each brief as already known. Without subagents, cover the same focuses in this session.
   - In Claude Code, use the built-in `Explore` agent type with the `explorer` model.
   - Done when every focus has reported, and each fact the plans need has a path or a source.
5. **Align with the user**: run question rounds (see Question Rounds). With a design given as `[context]`, its decisions are settled like a PRD's. Done when no open point would change the design or a plan, or every one is in the questions document, or recorded as assumed in a non-interactive session.
6. **Write the design**: read [design-template.md](references/design-template.md) and write `design-<slug>.md`, or update the design given as `[context]` or found in the folder. Remove every question the rounds answered from `questions-<slug>.md`, and add the ones left open (create the document when the folder has none). Done when every technical answer of the question rounds is in the design, every PRD requirement is covered, deferred or decided against in its Requirement Coverage, and every open point is in the questions document. With `--design-only`, validate the design as step 10 does for the design, review it (step 11, design only), and report (step 12).
7. **Outline**: split the work into milestones: one pull request each, in one area of the code, with at most `max_milestones` tasks (about eight is the target), ordered so each one leaves the project working, with real dependencies only. Put shared groundwork in an early milestone, and a milestone that waits on an open question last or behind its spike. Find what can run together at both levels (see Parallel Analysis).
   - **Size**: each task becomes one milestone of the esp-ship run and one builder, so apply Milestone Size of [plan-format.md](../../../references/plan-format.md) to the tasks and to the split of the epic: a target of 250k to 300k tokens of context per builder, one automatic compaction at most, rules and content before the wiring, a search on its own for one item or one set with its most tries and its fallback, and no reviewer score as an acceptance criterion.
   - **Worktree setup**: when the repository has none and the answers show the work needs one (see Ignored files), the first milestone adds it (`.worktreeinclude` and `worktrees.setup`, see [Worktree Setup](../../../README.md#worktree-setup)) and every later one needs it: the orchestrator reads the setup from the base branch for each new worktree. A repository that has a setup, or needs none, gets no such milestone.
   - **Owner gates**: a gate holds every milestone below it in the checklist, so place it as low as its dependents allow.
   - Present the outline (number, title, branch, dependencies, exclusive resources, task count, the requirements each covers, the gates), then what can run together at each level, the milestones and the tasks inside each one, and what stays in sequence by choice with its reason, and ask the user to approve or adjust it, unless the request already fixed the split. Done when the outline is approved or fixed by the request.
8. **Write the index and the plans**: read [loop-plan.md](../../../references/loop-plan.md) and its two examples, and the earlier epics of the repository when the conventions explorer found any. Write the index (goal and sources with links to the PRD and the design, how the folder is organized, working a milestone with the loop settings, branches and pull requests, the milestones checklist with the order rules and the Milestone Map, the parallel work, the decisions that bind every milestone each citing its `D<n>` or `P<n>`, deferred items, verified facts with their date, open questions as a link to the questions document, references), then one plan per milestone (branch, end state, required reading with the design, technical decisions citing their `D<n>`, the task checklist with the Task Map, one section per task with every field loop-plan.md lists, and the `R<n>` each task delivers). Each `**Validation**` line follows the test scope.
   - **`## Parallel Work`**: always write it, from the answers: the `**Mode**` line, then the exclusive resources by milestone. With `auto`, no other line of the index states a strict order. A pair of independent milestones that shares files has its reason here, in a sentence.
   - **`## Repositories`**: only when a milestone changes another repository, one list item per other repository (see Several Repositories).
   - **Task files and dependencies**: `**Files**` on every task, with the files or folders it changes: a missing list keeps its milestone from running beside any other, and the task from running beside another task. `**Depends**` names each task whose code it needs, and nothing else.
   - **Maps**: generate them once the documents are written, never by hand. The first command writes `### Milestone Map` after the milestones checklist, the second `### Task Map` after the task checklist of each plan not done:

     ```bash
     node "../../../scripts/orchestrate.mjs" map --epic <index> --project-dir <repo-root> --write
     node "../../../scripts/plan.mjs" map <milestone file> --write
     ```

   - **Owner gate rows**: `- [ ] **<what the owner does>** (needs <numbers>)`, with no link. Without `(needs ...)`, the gate waits on every row above it.
   - Done when every milestone of the outline has its plan or its gate row, the index has its `## Parallel Work`, every map is written, and every requirement of the PRD and every finding of the sources is covered by a task, deferred in the index, or decided against.

9. **Write the loop prompt**, the fallback runner, unless the epic spans several repositories: read [loop-prompt.md](references/loop-prompt.md) and fill its template into `prompt-<slug>-loop.md`. Done when it holds no `{{` and every slot has content.
10. **Validate**: run the Checks of loop-plan.md on the index and every plan not done, and fix each plan until its import (check 3) prints `valid: true` with at most `max_milestones` milestones. Check the design and the questions document: every decision has its ID and date, every ID a plan or the index cites exists, the questions document holds only open questions and its `**Next ID**` is above every ID used. Check that every relative link resolves. Write the maps again when a dependency, a file list or a title changed since, then run both map commands of step 8 with `--verify` in place of `--write`: each exits 0. Then read the epic as the orchestrator does (both commands write nothing; not with `--design-only`):

    ```bash
    node "../../../scripts/orchestrate.mjs" intake --epic <index> --project-dir <repo-root>
    node "../../../scripts/orchestrate.mjs" pool --epic <index> --project-dir <repo-root>
    ```

    - **`intake`**: fix each error it lists (`line <n>: ...`, a line of the index) and run it again until it exits 0. Then check that `mode`, and the `repo`, `depends_on` and `resources` of each unit, match the outline, that a `release` unit stands before each milestone that uses a library milestone, and add the `**Files**` of every task in the `files_missing` of a unit not merged.
    - **`pool`**: keep for the report the milestones that can run together (`units`, `peak`), the parallel limit (`max_parallel`), the workers (`workers`, with `pool_spare` spare ones), the `reason` when the peak is below the limit, and each pair in `apart` with its shared `files` or `resources`. `missing_files` must be empty. A pair in `apart` is reported, not fixed: change the split only when the owner agrees.
    - **Environment failure** (no `origin` remote, `gh` missing or not signed in): not an error of the index. The report says that the orchestrator did not read the index, and why, with no parallel limit or worker count.
    - Done when every check passes on every document, and both commands exit 0 or the report names the environment failure.

11. **Review** (unless `--skip-review`): read [review.md](references/review.md) and delegate the review to one subagent with a fresh context window and the session model (pass no model), briefed as review.md shows, with `<plugin-root>` this skill's `../../..` resolved to an absolute path. Without subagents, run the brief in this session. Act on its findings as review.md says, with question rounds for the B points, then validate again (step 10).
    - In Claude Code, use the `general-purpose` agent type.
    - Done when every finding is applied, answered or rejected with a reason, and step 10 passes again.
12. **Report** (see Output Guidance). Done when the report names every written file and the next step.

## Output Guidance

A short report: the folder, the design, the milestones, the decisions, the parallel work (from step 10, with the dependencies from `depends_on` and the tasks that run together from the Task Maps), what is left open, and how to start the epic: the orchestrator first, the loop as the fallback.

```markdown
### Epic: Post follow-up (8 milestones)

**Folder**: `_docs/tasks/2026-12-06_post-follow-up/`

- `design-post-follow-up.md`: 9 technical decisions, 3 alternatives rejected, every PRD requirement covered
- `00_post-follow-up.md`: index, read by the orchestrator with no error, 2 deferred items
- `01_reporting-and-tax-correctness.md` ... `08_platform-bff-auth.md`: 8 plans, 41 tasks, every import valid
- `prompt-post-follow-up-loop.md`: fallback runner, a prompt for agentic-forge's ralph loop, 10 iterations
- `questions-post-follow-up.md`: 1 open question (blocks 08, ordered last)

**Parallel work**: mode `auto`, at most 3 milestones at once (for example 03, 05 and 06), 5 workers (2 spare). These cannot overlap:

- 02 and 03: both change `src/api/routes.ts`
- 04 and 05: both use port 5173
- Tasks: 03 (T2, T3) and 06 (T1, T2, T4) build some at the same time, the other milestones build theirs in order
- Dependencies: 01 comes before every other milestone, 05 needs 02, 06 needs 04, 07 needs 03 and 05, 08 needs 07

**Questions**: 3 rounds, 14 answered (2 questions for engineering from the PRD). **Review**: 9 findings, 6 fixed, 2 answered, 1 rejected (already covered by 03 T4)

Next:

1. Review the folder, then merge it to `main`: both runners start from the index on `main`
2. Start the orchestrator, in a Claude Code session at the repository root (it needs Claude Code): `/esp-skills:esp-orchestrate _docs/tasks/2026-12-06_post-follow-up/00_post-follow-up.md`
3. Fallback, never at the same time: the `af run ralph-loop` command in the prompt's header, from the repository root
```

With `--design-only`, report the design, the questions document and the next step: run the esp-epic skill on the design once it is approved. For an update, list the milestones changed, added and left untouched instead of the full list, and the decisions added. In a non-interactive session, list each assumed decision. Run by a `plan` child of an orchestrator run, list each one with its queue item (`AO-<n>`), ask nothing, and leave out the next steps: the brief says how the child ends.
