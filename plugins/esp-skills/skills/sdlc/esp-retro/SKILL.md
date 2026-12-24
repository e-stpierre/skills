---
name: esp-retro
description: Retro of how agent sessions and runs performed, with context against a budget, tokens, durations, errors and improvement tasks. Use after an esp-ship, esp-ralph or esp-orchestrate run, or to check a time window's sessions against a context budget.
argument-hint: "[-d|--run-dir <path>...] [-s|--since <date>] [-e|--until <date>] [-S|--session <id>...] [-m|--match <text>] [-F|--focus <area>] [-o|--output <path>] [context]"
compatibility: Session transcripts are Claude Code files; in other harnesses the retro covers the run directories only. Requires Node 22 and git
---

# ESP Retro

## Overview

Look back at how a workflow performed, not at what it delivered: how large each session and subagent context grew against a budget, the tokens spent, how long each step took, how each session or iteration ended, and which errors, retries and leftovers it hit. The skill measures the Claude Code transcripts of the sessions in scope with `scripts/retro.mjs`, reads the esp-ship facts of each run directory, investigates every flag, and writes a short report that ends with improvement tasks. For what runs delivered, their decisions and findings, use the esp-recap skill instead.

`scope -> collect -> investigate -> compare -> report`

## Arguments

### Definitions

- **`[-d|--run-dir <path>...]`** (optional): An esp-skills run directory to review: the sessions of its project and window (`started_at` to `ended_at` or `updated_at`) that worked on it are selected, and its esp-ship files add the milestone facts. The other sessions of that window are listed apart (`other_sessions`) and counted nowhere. Repeat the option or pass a comma-separated list.
- **`[-s|--since <date>]`** (optional): First day, `YYYY-MM-DD`, or an ISO date-time. Without any scope option, the retro covers the last 7 days of the current project.
- **`[-e|--until <date>]`** (optional): Last day, `YYYY-MM-DD`, or an ISO date-time.
- **`[-S|--session <id>...]`** (optional): A Claude Code main session ID to include. Repeatable.
- **`[-m|--match <text>]`** (optional): Keep only main sessions whose first prompt contains this text, for example the marker of a loop prompt.
- **`[-F|--focus <area>]`** (optional): `budget` (context and tokens), `performance` (timeline, durations, end reasons), `issues` (flags and errors) or `all`. Defaults to `all`.
- **`[-o|--output <path>]`** (optional): Report file. Defaults to `<run-dir>/retro.md` with exactly one `--run-dir`; otherwise the report goes in the reply only.
- **`[context]`** (optional): What to look at or the question to answer ("why was iteration 3 killed?", "budget 250k/350k"). A soft and a hard budget given here replace the 300k and 400k defaults.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For where each input lives, what context means and the traps in the data, see [data-sources.md](references/data-sources.md): read it before the first collect of a session
- For the budget check, see [context-budget.md](references/context-budget.md): read it when the focus is `budget` or `all`
- For the timeline, durations and end reasons, see [workflow-performance.md](references/workflow-performance.md): read it when the focus is `performance` or `all`
- For how to investigate each flag kind, see [issue-investigation.md](references/issue-investigation.md): read it when the focus is `issues` or `all`, and whenever `collect` returns flags
- For the report shape, see [report-template.md](references/report-template.md): read it before writing the report
- For the run directory files, see [run-directory.md](../../../references/run-directory.md): read it when a run file is not covered by the script output

## Core Principles

- Measure, then judge: every number in the report comes from the `collect` output or from a transcript line you read, with its session or agent ID. Say "not measured" rather than estimate
- Read-only: leave every run directory, transcript and working tree unchanged. The only file written is the report
- Read transcripts in slices: a JSONL transcript can hold megabytes, so read a few lines around a timestamp, or extract fields with a short `node -e` script. Never print a whole transcript
- Explain every flag: a flag left unexplained is an open question in the report, never silently dropped
- Generic advice names a config key or a prompt change: an improvement task says what to change, where, and to what value
- Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`retro.mjs`) is the plugin's script, `../../../scripts/<name>` from this directory

## Skill-Specific Guidelines

### Script

For the options, run `node "../../../scripts/retro.mjs" --help`. What the help does not say:

- The script takes long option names only: pass `-S <id>` as `--session <id>` and `-s` as `--since`
- `--errors` lists every tool error and API error; without it the output holds counts and up to 3 API error samples per agent
- `--format md` prints a markdown digest of the same data, for a quick look; the steps use the JSON
- Exit codes: `0` success, `1` failure (for example an unknown session or an unreadable `run.json`), `2` usage error

### Scope Without Transcripts

In a harness that writes no Claude Code transcripts, `collect` returns no sessions. Review the run directories only: milestone `usage`, `budgets_used`, decisions and probe files, and say in the report that agent context was not measured.

## Instructions

1. **Parse arguments**: read each option by its short or long name (`-d` or `--run-dir`, `-s` or `--since`, `-e` or `--until`, `-S` or `--session`, `-m` or `--match`, `-F` or `--focus`, `-o` or `--output`; `--name=<value>` works too) and `[context]`. Done when the scope options, the focus, the budget and the output path are known.
2. **Pick the scope**: with no scope option, take what `[context]` names (a run ID: find it with `node "../../../scripts/runs.mjs" index --last 30d` and match on `id`). When it names nothing, take the latest run of this repository from that index when it ended in the last day, otherwise the last 7 days of the project. For a ralph loop, add `--match` with a phrase of its prompt when the project also holds unrelated sessions. Done when the `collect` options are set.
3. **Collect**: run `node "../../../scripts/retro.mjs" collect` with the scope, `--soft` and `--hard` when the budget differs from the defaults, and `--errors` when the focus is `issues` or `all`. Read the whole output. With no session and no run, say what was searched (`scope`) and stop. Done when every session, flag and run of the output is known.
4. **Read the references** for the focus (see Additional Resources): done when each applicable reference is read.
5. **Investigate every flag** as issue-investigation.md says for its kind, and every session or iteration whose end reason is not a final answer. Read the transcript behind it in slices: the agent's `text` blocks and its `Agent`, `SendMessage` and `Skill` calls show what it decided and why. Done when each flag has a cause or is marked unexplained.
6. **Compare with the previous retro**: look for an earlier `retro.md` in the run directories of the same repository (`runs.mjs index --repo <name>`), or a report the user names. Keep the wording of an open improvement task that still applies, and mark a fixed one as fixed. Done when the comparison is made or no previous retro exists.
7. **Write the report** from report-template.md: budget verdict first, then the sections the focus calls for, then the improvement tasks. Write it to `--output`, or to `<run-dir>/retro.md` for one run directory. An `--output` inside the working tree of a running loop would ride into its next commit: give the report in the reply instead. Follow the esp-markdown skill for the file. Done when every session in scope has an end reason, every flag is explained, and every issue has a matching improvement task.

## Output Guidance

Reply with the budget verdict (one line per budget rule, with its status marker), the three to five issues that matter most, the improvement tasks, and the report path when a file was written. Keep the reply under 40 lines: the details belong in the report.
