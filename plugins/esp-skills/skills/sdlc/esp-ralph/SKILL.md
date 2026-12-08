---
name: esp-ralph
description: Build a ralph loop prompt from a task list (an improvement backlog, a findings document), a plan or a task, then launch the esp-ralph-loop workflow, one task per iteration. Use when asked to run a ralph loop.
argument-hint: "[-y|--yes] [-P|--prompt <file>] [-m|--max-iterations <n>] [-a|--model <model>] [-e|--effort <level>] [-d|--run-dir <path>] [source]"
compatibility: "Requires Claude Code (the loop runs as a saved workflow through its Workflow tool), git and Node 22. Other harnesses get a refusal message"
---

# ESP Ralph

## Overview

Run a list of tasks as a ralph loop: one fresh `esp-iterator` agent per iteration does one task of the list, commits and stops, until the list is complete, blocked or out of iterations. The typical source is a document that tracks many small, independent tasks (an improvement backlog with a progress checklist and one details section per item, a findings document with one status line per finding), where each task fits one agent and one context. A workflow cannot ask anything, so this skill does the talking: it detects the kind of source, checks a plan against the loop plan structure and adapts it with the user, fills the prompt template with what the source and the repository already say, asks only for what is missing, writes `prompt.md` into a run directory for review, then launches the `esp-ralph-loop` saved workflow in the background. While the loop runs, a plain message in this session steers it. The loop needs a harness that runs saved workflows: elsewhere the skill refuses with a clear message.

Each iteration is itself a subagent of the workflow and cannot spawn subagents, so every unit must be work one agent does in its own context. A skill that delegates to subagents runs inline in the iteration, in one context. Work that ships one pull request per milestone through the esp-ship skill (its builders and verifiers are subagents) is an epic: plan it with the esp-epic skill, whose loop prompt runs on agentic-forge's ralph loop, where each iteration is a top-level session that can spawn subagents.

In Claude Code, the saved workflow is `esp-skills:esp-ralph-loop`, launched with the Workflow tool.

`detect -> build -> review -> launch -> (steer) -> report`

## Arguments

### Definitions

- **`[-y|--yes]`** (optional): Launch without the review step. Always on in a non-interactive session.
- **`[-P|--prompt <file>]`** (optional): Launch this prompt file as it is: no detection, no building, no review.
- **`[-m|--max-iterations <n>]`** (optional): Most iterations of this launch. Defaults to `ralph.max_iterations` (`25`).
- **`[-a|--model <model>]`** (optional): Model of every iteration, named as in [model-selection.md](../../../references/model-selection.md). Defaults to the session model.
  - In Claude Code, the workflow passes it to each iteration agent as is, so it is an agent model alias (`opus`, `sonnet`, `haiku` or `fable`): a tier (`low`, `medium`, `high`) maps to its alias and effort through the Tiers table of model-selection.md before the launch (an explicit `--effort` still wins), and any other value that is not an alias is a usage error: report it and stop in step 3.
- **`[-e|--effort <level>]`** (optional): Reasoning effort of every iteration: `low`, `medium`, `high`, `xhigh` or `max`. Defaults to the agent's own.
- **`[-d|--run-dir <path>]`** (optional): Reuse this run, for a relaunch after a stop: its `prompt.md` and `notes.md` carry over. Without it, the skill creates a run under `runs.root`.
- **`[source]`** (required unless `--prompt` or `--run-dir`): A path to a document that tracks its own work (an improvement backlog, a progress checklist, a task list, a findings document), a path to an esp-plan plan, or a free-text task.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the prompt slots and the rules for filling them, see [ralph-prompt-template.md](references/ralph-prompt-template.md): read it in step 6
- For a filled prompt, see [tracker-prompt.md](references/examples/tracker-prompt.md) (the `tracker` preset) and [plan-prompt.md](references/examples/plan-prompt.md) (the `plan` preset): read the one of the detected preset in step 6
- For the generic loop rules the prompt must not repeat, see [esp-iterator.md](../../../agents/esp-iterator.md): read it in step 6
- For the structure a loop plan needs, its checks and how to adapt a plan, see [loop-plan.md](../../../references/loop-plan.md), with a [plan index](../../../references/examples/loop-plan-index.md) and a [milestone document](../../../references/examples/loop-plan-milestone.md): read them in step 5
- For the run directory, the notes format and `runs.mjs`, see [run-directory.md](../../../references/run-directory.md): read it when a `runs.mjs` call fails
- For the classes and decision logging, see [decision-policy.md](../../../references/decision-policy.md): read it before logging a decision

## Core Principles

- The prompt holds only what is specific to the task: the generic loop rules live in `esp-iterator.md`, and the iteration status comes from the workflow schema
- Ask only for what the source and the repository leave open
- The prompt lives in the run directory (`<run-dir>/prompt.md`), outside the repository
- The loop runs in the background. This session stays the user's channel to it: it records every correction in `notes.md` and reports the end
- Run every script as a shell command, with long option names. Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`runs.mjs`) or `scripts/<name>` is the plugin's script, `../../../scripts/<name>` from this directory
- Log each decision this session makes with `runs.mjs decision`, when it is made

## Skill-Specific Guidelines

### Configuration

Read the section once at the start:

```bash
node "../../../scripts/config.mjs" get ralph
```

If the command exits with code 1 (invalid config), report its error and stop. If `node` is missing, say the skill needs Node 22 and stop.

- `ralph.max_iterations` (default `25`): iterations of one launch, unless `--max-iterations` is given
- `ralph.no_progress_limit` (default `2`): consecutive iterations with no new commit and no progress note before the loop stops

### Presets

- **`tracker`** (the main use): a readable document with a list of tasks, marked by a checklist (`plan.mjs tasks <source>` returns packages) or one status line per item (`Status:`, `Decision:`, `[ ]`). The units are its items, one per iteration, and the tracker is the document itself. The pick rule, filters and status vocabulary come from how the document marks its items. An improvement backlog is the typical shape: a `Progress Tracking` checklist (`- [ ] IMP-012: <title>`) in order, and one details section per item with its `**Status**`, problem, files and acceptance criteria. An item that is not a code change (a `PR:` item that opens a pull request, then branches on) is a unit like the others
- **`plan`**: `node "../../../scripts/plan.mjs" parse <source>` exits `0`. The unit is one milestone, picked as the first one not done whose Depends are done, and verified by its Validation lines
  - **Tracker**: `Done: M<n>` run notes (esp-plan writes no checklist), with `Started: M<n>`, milestone notes and the pull request URL in the run notes too, so the plan stays unchanged and `plan.mjs parse` keeps passing
  - **Variant**: a plan with its own `## Progress Tracking` checklist (a context section) marks done milestones by checking their boxes instead
  - **Completion**: every milestone done (plus the pull request, when the plan ends with one)
- **`task`**: free text, or a path that holds neither. Write the task in a few sentences under Source and split it into a short numbered list of units under Unit. Progress goes to the run notes (`Started: <unit>`, `Done: <unit>`)

**Not a ralph source**: an epic, a loop plan whose milestones each ship as one pull request through the esp-ship skill (an index whose checklist links milestone documents with task lists, or a source that says each milestone is its own pull request). esp-ship builds each task in a builder subagent, which a loop iteration cannot spawn, so it would build the whole milestone in one context. Stop with this message and do nothing else: `This plan ships one pull request per milestone through esp-ship, which needs subagents that an esp-ralph iteration cannot spawn. Plan it with the esp-epic skill (--epic <index> to adopt this one), and run the loop prompt it writes with agentic-forge's ralph loop, where each iteration is a top-level session.`

A path that does not exist is an error, not free text: report it and stop.

### Slot Sources

- **`repo`**: `git rev-parse --show-toplevel`
- **branch** (named in `procedure`): the branch the source names; else the current branch when it is not the default branch; else a new name per `branch.pattern` (`config.mjs get branch`), created by the first iteration with `esp-branch`
- **`verify`**: the unit's own validation lines first, then the package scripts (`package.json` `scripts`, `Makefile`, `pyproject.toml`, `justfile`) and the gate commands `AGENTS.md` names. Per unit, scope them to the tests of the change
- **`commit`**, **`conventions`**: `AGENTS.md`, `CLAUDE.md` and the user's global instructions in context (commit skills, naming rules, files never to edit, local references never to name)
- **`finish`**: the pre-PR checks the repository documents (for example `pnpm check`), then `esp-pr`, when the source or the user expects a pull request
- **`questions`**: the source's own bar when it has one; otherwise the template default

### Steering

While the loop runs, treat every message from the user that is about the loop as a correction for the next iteration:

1. Find the run: the run directory this session launched, or `node "../../../scripts/runs.mjs" index --status running --workflow esp-ralph` when it is not known.
2. Record the message, in the user's words: `node "../../../scripts/runs.mjs" notes --append "<message>" --from operator --run-dir <run-dir>`.
3. Confirm in one line that the next iteration applies it. The iteration running now does not see it.

A request to stop, pause or cancel is recorded the same way (`Stop the loop: <reason>`): the next iteration ends the loop with `status: blocked`. To stop at once instead, stop the workflow task itself.

## Instructions

1. **Refuse outside Claude Code**: the loop runs only as a saved workflow, and only Claude Code runs them. Tell from the session whether it can launch a saved workflow: your own knowledge of the harness you run in counts, and so does the list of tools the session offers.
   - In Claude Code, the session offers the Workflow tool, and the `esp-skills:esp-ralph-loop` workflow is listed.
   - Without it, stop with this message and do nothing else (no script, no run directory, no prompt file): `esp-ralph needs Claude Code: its loop runs as the esp-ralph-loop saved workflow, which this harness cannot launch. Run it from Claude Code, or work through the task here without the loop.` Done when the session can launch the workflow.
2. **Parse arguments**: read each option by its short or long name (`-P` or `--prompt`, `-m` or `--max-iterations`, and so on; `--effort=<level>` works too) and `[source]`. Without `[source]`, `--prompt` or `--run-dir`, ask the user for the source (in a non-interactive session: report the missing source and stop). Done when the source, or the prompt file or run to reuse, is known.
3. **Load configuration** (see Configuration), and resolve `max_iterations`, `model` and `effort` from the arguments first, then the config. `no_progress_limit` comes from the config only.
4. **Reuse a prompt or a run**:
   - With `--prompt <file>`: check that the file exists, take it as the task file unchanged, and go to step 8 (no check, no build, no review).
   - With `--run-dir <path>` and no `[source]`: read the run (`runs.mjs get --run-dir <path>`), take `<path>/prompt.md` as the task file (report and stop when it is missing), and go to step 8. Its `notes.md` carries over, so the next iteration resumes where the last one stopped.
   - Otherwise continue with step 5. Done when the task file is known, or the check is next.
5. **Check the plan** (a file source; skip it for a free-text task): pick the preset (see Presets; an epic stops here with the message of Not a ralph source), then read the source in full with every sub-plan it links, and run the Checks of loop-plan.md. When they all pass, go on. Otherwise list each gap with its proposed change (see Adapting there) and, in an interactive session without `--yes`, ask the user, with the session's question tool if it has one, otherwise in plain text: **Apply** (recommended), **Skip** (build the prompt from the plan as it is) or **Cancel** (stop). Ask each open question of the plan the same way, one at a time, and write the answers into the plan. In a non-interactive session or with `--yes`, apply only the additions, and keep each split and each open question to log as a decision in step 7.1. When an edited plan file is tracked in the repository, tell the user it must reach the branch the loop starts from before the launch. Done when every check passes, or each remaining gap is accepted or logged.
6. **Build**: with the preset of step 5 (or picked now for a free-text task, see Presets), read the template, the example of the preset, `esp-iterator.md`, the source in full, `AGENTS.md`, `CLAUDE.md` and the package scripts. Fill every slot (see Slot Sources), following the filling rules at the top of the template. For each slot still empty, ask the user, with the session's question tool if it has one, otherwise in plain text, one question at a time with the recommended answer first. In a non-interactive session, use the slot's template default, or your best reading of the source when it has none, and keep each choice to log as a decision in step 7.1. Done when every slot has content and nothing in the draft repeats a rule of `esp-iterator.md`.
7. **Review**:
   1. Create the run, or reuse `--run-dir`: `node "../../../scripts/runs.mjs" create <slug> --workflow esp-ralph --title "<title>" --repo <repo> --branch <branch>` (it prints `run_dir`). Log the non-interactive choices of steps 5 and 6 as decisions.
   2. Write the prompt to `<run-dir>/prompt.md`. Check that it holds no `{{`, no `<!--` and no `ralph_complete`, `ralph_failed` or `promise` block.
   3. Without `--yes` and in an interactive session, show the path and the summary (see Templates), then ask the user, with the session's question tool if it has one, otherwise in plain text: **Launch** (recommended), **Edit** or **Cancel**. On Edit, apply the user's change to `prompt.md` (or wait for them to edit it), show the summary again and ask again. On Cancel, run `runs.mjs update --status canceled --run-dir <run-dir>`, log the decision, and stop.
   4. Done when the user chose Launch, or `--yes` or a non-interactive session skipped the question.
8. **Launch**:
   1. With a reused run, set it running again: `runs.mjs update --status running --run-dir <run-dir>`. With `--prompt` and no run, create one as in step 7.1, taking the title and the repository from the prompt's `# Ralph Task:` and `**Repository**:` lines (else the file name and the current repository), then copy the prompt file unchanged to `<run-dir>/prompt.md` and take that copy as the task file, so `--run-dir` can resume the run.
   2. Log the launch as a decision (`phase: launch`, the preset, `max_iterations`, `refs`: the prompt path).
   3. Launch the `esp-ralph-loop` saved workflow with `args: { task: "<prompt path>", run_dir: "<run-dir>", max_iterations: <n>, no_progress_limit: <n>, plugin_root: "<plugin-root>" }`, where `<plugin-root>` is this skill's `../../..` resolved to an absolute path, adding `model` and `effort` only when set. It returns at once; the loop runs in the background.
      - In Claude Code, call the Workflow tool with `name: "esp-skills:esp-ralph-loop"` and these `args`.
   4. Tell the user it started, with the run directory and how to steer and stop it (see Output Guidance). Done when the launch returned a task ID.
9. **Steer**: until the workflow ends, record each user message about the loop (see Steering).
10. **Report**: when the workflow's notification arrives, read its return value (`reason`, `blocker`, `run_dir`, `iterations`, `commits`):
    1. Set the run status from the end reason with `runs.mjs update --status <status> --run-dir <run-dir>`: `done` on `complete`, `blocked` on `blocked`, `halted` on `max_iterations`, `no_progress` or `agent_failures`, and `failed` when the workflow itself failed (no return value, its error as the blocker). The last iteration may have set it already; setting it again is harmless.
    2. Log the end reason as a decision (`phase: report`, `source: policy`, the blocker in `rationale` when there is one).
    3. Report the end (see Output Guidance). Done when the run status matches the end reason and the report is sent.

## Output Guidance

Reply in short markdown for the user.

- **Launch**: one line with the run directory and the iteration limit, then two lines: "Steer: send a message here, the next iteration applies it." and "Stop: ask me to stop the loop (it ends at the next iteration), or stop the workflow task to end it at once."
- **Report**: the end reason in plain words (complete, blocked, out of iterations, no progress, agent failures), the number of iterations, one bullet per iteration with its summary and short commit SHAs, the blocker when there is one, and the relaunch when the work is not done: the esp-ralph skill with `--run-dir <run-dir>`. End with one line offering the esp-retro skill on the run, to check its context budget, durations and errors.
- **Cancel or error**: one line with what stopped the skill and the fix to try.

## Templates

The review summary, five lines:

```markdown
**Prompt**: `~/.esp-skills/runs/2026-11-16-improvements/prompt.md`

- **Source**: `docs/tasks/improvements.md` (preset `tracker`, 9 items, 5 done)
- **Unit**: one item, the first unchecked one of Progress Tracking
- **Tracker**: its checkbox and its `**Status**` line, in the document
- **Verify**: the item's acceptance criteria, with the tests of the change only
- **Finish**: `pnpm check`, then `esp-pr`; complete when every item is checked and the PR is open
```

The end report:

```markdown
**Ralph loop complete** after 5 iterations (`~/.esp-skills/runs/2026-11-16-improvements`)

- 1: IMP-006 done, new rows appear in an empty list (`a1b2c3d`)
- 2: IMP-007 done, every dropdown sorted alphabetically (`d4e5f6a`)
- 3: IMP-008 done, sortable table headers (`b7c8d9e`)
- 4: IMP-009 done, uniform page size (`c1d2e3f`)
- 5: finish step, PR https://github.com/o/reports-app/pull/88 opened
```
