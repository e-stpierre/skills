---
name: esp-recap
description: Sourced recap of past esp-skills runs. Use to summarize what runs did, to report their risky decisions and critical findings, or to answer why a past run did something.
argument-hint: "[-k|--risks] [-a|--all] [-s|--since <date>] [-e|--until <date>] [-l|--last <span>] [-g|--repo <name>] [-t|--status <status>...] [-x|--run-risk <level>] [context]"
---

# ESP Recap

## Overview

Tell the user what happened across their runs, what was risky, or why a decision was made, with a source for every statement. The skill reads the run directories (`run.json`, `summary.md`, `decisions.jsonl`, the step records of `ship.json`, review findings) that `esp-ship` and the other workflow skills leave behind, older `esp-go`, `esp-go-light` and `esp-build` runs included, under every root in `recap.roots`. It has three modes: recap (the default), risk report (`--risks`), and Q&A when `[context]` is a question. `scripts/recap.mjs` selects the runs and returns compact JSON with the path of each artifact, so the skill reads only what it needs.

## Arguments

### Definitions

- **`[-k|--risks]`** (optional): Risk report mode: high-risk decisions, critical findings, and runs that halted or wait for a human.
- **`[-a|--all]`** (optional): No date filter. Without it and without a date option, the recap covers the last `recap.default_range_days` days.
- **`[-s|--since <date>]`** (optional): First day, `YYYY-MM-DD`, matched on the run directory date.
- **`[-e|--until <date>]`** (optional): Last day, `YYYY-MM-DD`.
- **`[-l|--last <span>]`** (optional): Shortcut for `--since`: `<N>d`, `<N>w` or `<N>h` (for example `3d`).
- **`[-g|--repo <name>]`** (optional): Only runs of this repository, matched on the end of the `run.json` `repo` (`api` matches `o/api`).
- **`[-t|--status <status>...]`** (optional): `run.json` statuses (`merged`, `halted`, `awaiting-human`, ...). Repeat the option or pass a comma-separated list.
- **`[-x|--run-risk <level>]`** (optional): Only runs whose `max_risk` is at least `low`, `medium` or `high`. A run filter in every mode.
- **`[context]`** (optional): Empty for a recap of the range; a run ID or run directory path for the recap of one run; a question ("why did we rotate refresh tokens?") for Q&A. With `--risks`, extra words narrow the report.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the run directory layout and the artifacts, see [run-directory.md](../../../references/run-directory.md): read it when a Q&A answer needs a file the script output does not cover
- For `summary.md`, see [summary-template.md](../../../references/summary-template.md): read it when quoting or explaining a run summary
- For decision classes and risk levels, see [decision-policy.md](../../../references/decision-policy.md): read it when explaining a class or a risk level

## Core Principles

- Every statement cites its source: a run artifact path (with a line for `decisions.jsonl`), a commit SHA, or a pull request URL. Say "no record" rather than guess
- Read through `recap.mjs`. Open a run file directly only when its path came from the script output
- Read-only: report from the runs and leave every run directory and the repository unchanged
- Report what the runs say, not what the code does today. When the two may differ, say so and point to the commit
- Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository. A bare script name (`recap.mjs`) or `scripts/<name>` is the plugin's script, `../../../scripts/<name>` from this directory

## Skill-Specific Guidelines

### Configuration

Read the section once at the start:

```bash
node "../../../scripts/config.mjs" get recap
```

If the command exits with code 1 (invalid config), report its error and stop. If `node` is missing, say the skill needs Node 22 and stop.

- `recap.roots` (default `["~/.esp-skills/{repo}/runs"]`): runs roots to read; `{repo}` reads the runs of every repository. Add another root (for example a shared or archived runs directory) to recap its runs too. `runs.root` is always read
- `recap.default_range_days` (default `7`): days covered when no date option is given, today included
- `recap.fan_out_threshold` (default `5`): above this number of runs, digest them in parallel subagents, one batch each

### Script

For the commands and options, run `node "../../../scripts/recap.mjs" --help`. What the help does not say:

- The script takes long option names only: pass `-s 2026-11-01` as `--since 2026-11-01`, and `--run-risk` as `--risk`
- Every item it returns carries a `source` path
- The steps use these output fields: `roots`, `range`, `fan_out` and `batches` (run paths per subagent) from `collect`, and the `git` entries (repo, branch, commits, files) from `sources`
- Exit codes: `0` success, `1` failure (for example an unknown run), `2` usage error

### Workflow Names

A digest's `workflow` comes from `summary.md`, and `run_workflow` keeps the `run.json` value. Report an esp-ship run with its `track` (`{ current, history }`): `esp-ship, inline`, `esp-ship, orchestrated`, or `esp-ship, inline then orchestrated` when `history` holds both. Runs from before `0.8.0` have no `track`: report them under their recorded names (`esp-go`, `esp-go-light`). When `run_workflow` is `esp-go-light` and the summary says `esp-go`, the run escalated: report "started as esp-go-light, escalated to esp-go". An `esp-orchestrate` run is a parent run: each of its units is an esp-ship run under `units/<id>/`, with a `parent`. Child runs (`units/<id>/`, and `tasks/<id>/` of an overseer run) come nested in their parent's `units` from `collect` and `show`, and the parent digest lists them in `children` (`id`, `path`, `status`, `pr`). Report them under their parent, never as separate runs. `risks` and `sources` items carry the `parent` ID of a child run. A unit ID is unique only within its parent (see One-run recap).

### Fan-Out

When `collect` returns `fan_out: true`, delegate each entry of `batches` to a subagent with a fresh context window, in parallel when the harness supports it, otherwise one after another. Each prompt gives the run paths of the batch, the user's question or "recap", and asks the subagent to run `node "<plugin root>/scripts/recap.mjs" show <path>` for each run, read only the files it lists, and return at most 5 lines per run: title, status, what was delivered, the decisions and findings worth attention with their sources. Replace `<plugin root>` with this skill's `../../..` resolved to an absolute path. Keep only the returned digests. Without subagents, process the batches one after the other in this session: the digests are the same either way.

In Claude Code, use the built-in `general-purpose` agent type for each batch.

## Instructions

1. **Parse arguments**: read each option by its short or long name (`-k` or `--risks`, `-l` or `--last`, and so on; `--last=<span>` works too) and `[context]`. The mode is risk report with `--risks`; one-run recap when `[context]` is a run ID or an existing run directory; Q&A when `[context]` is any other text; otherwise recap. Done when the mode and the filters are known.
2. **Load configuration** (see Configuration).
3. **Recap mode**:
   1. Run `recap.mjs collect` with the filters. With no run, say which roots and range were read (`roots`, `range`) and suggest `--all` or a wider `--last`.
   2. With `fan_out: true`, digest the batches in subagents (see Fan-Out). Otherwise use the digests as they are, and run `show` on a run only when its digest leaves out something the user asked for.
   3. Write the recap (see Output Guidance): done when every run in range has its bullet and every statement its source.
4. **One-run recap**: run `recap.mjs show <run-id|path>` (`<parent-id>/<unit-id>` for one unit; when a bare ID is ambiguous, pick the candidate the user meant or ask). For a parent run, run `show` on a unit only when its digest in `units` leaves out something the user asked for. Use the summary sections first; read the plan or a step record only when the summary does not answer. Done when the recap covers the run's outcome, its decisions worth attention and its critical findings, each with its source.
5. **Risk report**: run `recap.mjs risks` with the filters, plus `--min-risk medium` (or `low`) when the user asks for lower-risk decisions too; `--min-risk` sets the decision threshold, apart from the `--run-risk` run filter. For each item, open its source only when the line in the output is not enough to explain it. Group by run. Done when every item of the output is in the report with its source.
6. **Q&A**: go through the sources in this order and stop as soon as the question is answered:
   1. Run `recap.mjs sources --question "<question>"` with the filters. When it finds nothing in range, run it again with `--all` before giving up.
   2. Decisions: read the top matches; their `rationale` and `alternatives` often answer "why".
   3. Summaries: read the matching sections.
   4. Git: when the answer is still open, in the run's repository (`git` entries give the repo, branch, commits and files), run `git log --oneline <base>..<sha>` or `git show --stat <sha>` for the listed commits, and `git log -L` or `git blame -L <range> <file>` for the lines in question. Skip this step when the repository is not available locally, and say so.
   5. Pull requests: when still open, `gh pr view <url> --json title,body,comments,reviews` for the listed URLs.
   6. Answer with the sources used (see Output Guidance). When the sources disagree, give both and say which is newer.
7. **Report errors**: when the output lists `errors` (unreadable `run.json` files), mention the paths in one line at the end.

## Output Guidance

Answer in plain markdown for the user, short and scannable. Lead with the answer, then the details, then the sources.

- **Recap**: a one-line scope (`5 runs, 2026-11-04 to 2026-11-10, roots: ...`), then one bullet per run grouped by repository: title, workflow (with the track of an esp-ship run), status, PR, one line on the outcome, and the decisions or findings worth attention. A parent run (`esp-orchestrate`) gets its own heading instead of a repository group: one line on what landed, then one sub-bullet per unit with its repository, status and PR. End with what needs the user: halted, blocked, `paused` and `awaiting-human` runs and units, open follow-ups.
- **Parent run** (one-run recap of an `esp-orchestrate` run): the parent's outcome and decisions first, then one bullet per unit from `units` (title, repository, status, PR, outcome), then the unit decisions and findings worth attention, each cited with its unit path.
- **Risk report**: one section per severity (🔴 critical findings and high-risk decisions, 🟡 medium when asked), each item with the run, what was decided or found, how it was resolved, and the source. Then the stopped runs.
- **Q&A**: the answer in one to three sentences, then the evidence as a short list, then a `Sources` list.
- **Sources**: use the paths from the script output, `decisions.jsonl:<line>` for decisions, `summary.md#<section>` for summary sections, short SHAs for commits and the full URL for pull requests.

## Templates

```markdown
**Recap**: 3 runs, 2026-11-04 to 2026-11-10 (roots: ~/.esp-skills/api/runs, ~/.esp-skills/web/runs, ~/archive/esp-runs)

### o/api

- **Add token refresh** (esp-ship, orchestrated, merged, [#42](https://github.com/o/api/pull/42)): refresh is implemented in three commits. High-risk decision D001: tokens rotate on every use (`.../2026-11-08-add-token-refresh/decisions.jsonl:1`)

### o/web

- **Fix login typo** (esp-ship, inline then orchestrated, halted): stopped on the wall-time budget (`.../2026-11-09-fix-typo/summary.md#Outcome`)
- **Rename config keys** (esp-go-light, merged): an older run, the keys are renamed in one commit (`.../2026-11-05-rename-keys/summary.md#Outcome`)

**Needs you**: Fix login typo is halted; resume it by invoking the esp-ship skill with `--resume --run-dir <path>`.
```

```markdown
Refresh tokens rotate on every use because a stolen token then works only once (D001, high risk). The alternative, keeping tokens for their full lifetime, was rejected.

- Implemented in `abcdef1`, `src/auth/refresh.ts`
- The review raised no objection; PR #42 merged it

**Sources**

- `~/.esp-skills/api/runs/2026-11-08-add-token-refresh/decisions.jsonl:1`
- `~/.esp-skills/api/runs/2026-11-08-add-token-refresh/summary.md#Outcome`
- https://github.com/o/api/pull/42
```
