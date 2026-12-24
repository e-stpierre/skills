---
name: esp-cleanup
description: Delete the old files of finished esp-skills runs, or register that cleanup as a scheduled job. Use only when asked to clean up old runs, to free the disk space they take, or to schedule their cleanup.
argument-hint: "[-n|--dry-run] [-s|--schedule] [context]"
---

# ESP Cleanup

## Overview

Free the disk space of past esp-skills runs, in every repository. Past `runs.heavy_retention_days`, a finished run keeps only its base files (record, plan, decisions, summary, notes, state, review findings); past `runs.retention_days`, its whole directory goes. `scripts/cleanup.mjs` decides and deletes. The skill runs it once, or registers it as a scheduled job, so no other skill has to think about cleanup.

## Arguments

### Definitions

- **`[-n|--dry-run]`** (optional): Report what would be deleted, and delete nothing.
- **`[-s|--schedule]`** (optional): Register the cleanup as a scheduled job (see Scheduled Job) instead of running it. With `--dry-run`, show the job without registering it.
- **`[context]`** (optional): With `--schedule`, when the job runs, in plain words (`every Monday at 9:00`). Defaults to every day at 12:00.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Core Principles

- Deletion is permanent, and only `cleanup.mjs` deletes: what it keeps stays, also when the user expected more to go. Report it and name the setting instead of deleting by hand
- A run that is not finished is never touched. Its status is changed only when the user asks
- Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`cleanup.mjs`) or `scripts/<name>` is the plugin's script, `../../../scripts/<name>` from this directory

## Skill-Specific Guidelines

### Configuration

The script reads both ages from the user config (`~/.esp-skills/config.json`) and ignores the config of the current repository, since it acts on the runs of all of them:

- `runs.heavy_retention_days` (default `14`): days after the end of a run to keep its heavy files (scratch, screenshots, logs, diffs)
- `runs.retention_days` (default `365`): days after the end of a run to keep its directory

`0` keeps forever. To change one, invoke the esp-config skill, for example with `set --key runs.heavy_retention_days 7`, without `--project`.

### Scheduled Job

One job per computer covers every repository. Its prompt is self-contained, since each run starts with no memory of this session:

```text
Invoke the esp-cleanup skill of the esp-skills plugin with no arguments, and end with its report. Do nothing else.
```

- With a tool of the harness that creates scheduled tasks on this computer, use it, with the task ID `esp-cleanup`, the title `Clean up esp-skills runs`, the prompt above and the schedule as the tool expects it (a daily run at 12:00 is `0 12 * * *` in cron form). A cloud schedule does not fit: it cannot reach the files of this computer
- When a task `esp-cleanup` exists, update it instead of creating a second one
- Without such a tool, register nothing. Give the user the command for their own scheduler (cron, or the Windows Task Scheduler), which needs no model: `node <absolute path of cleanup.mjs>`. The path holds the version of the plugin in most installs, so say that it changes with a plugin update

In Claude Code, the tool is the scheduled tasks of the desktop app. Tell the user that the job runs while the app is open and the computer is awake, that a missed one runs at the next launch, and that running it once from the task list lets them approve its command, so later runs do not wait for a permission.

## Instructions

1. **Parse arguments**: read each option by its short or long name, and `[context]`. `[context]` without `--schedule` is a usage error when it names runs or an age: explain that the settings decide (see Configuration), and stop.
2. **Clean up** (without `--schedule`): run the script, with `--dry-run` when given:

   ```bash
   node "../../../scripts/cleanup.mjs" [--dry-run]
   ```

   Exit code `0` is a success, `1` with JSON means that some files could not be deleted (`errors`), and `1` or `2` without JSON is an invalid config or a usage error: report it and stop. If `node` is missing, say the skill needs Node 22 and stop. Done when the report covers the output (see Output Guidance).

3. **Schedule** (with `--schedule`): run the script with `--dry-run` first and report it, so the user sees what the first job will delete. Then register or update the job (see Scheduled Job), unless `--dry-run` was given. Done when the tool confirmed the task, or the user has the command to schedule.

## Output Guidance

A few lines, sizes in MB or GB:

- **Freed**: the total (`freed_bytes`), then the number of runs trimmed to their base files (`trimmed`) and deleted (`deleted`), with the largest three. A dry run says "would free"
- **Kept**: the number of runs kept, and both ages in use
- **Never finished**: the runs in `unfinished`, with their status and date. Each keeps all its files until it ends
- **Errors**: each path in `errors` with its message, and that the next cleanup tries again
- With `--schedule`: the schedule, the task and the first deletion to expect

With nothing to delete, one line is enough.

```markdown
**Freed 1.5 GB** from 19 runs (heavy files past 14 days); no run is past 365 days.

- Largest: paper-art-models-05 (408 MB), paper-art-models-02 (275 MB), paper-art-models-03 (273 MB)
- Kept: 193 runs
- Never finished: 2026-11-28-codex-release (running since 2026-11-28)
```
