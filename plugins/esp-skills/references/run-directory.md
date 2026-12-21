# Run Directory

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command. A script named `scripts/<name>` (or a bare `<name>.mjs`) is the plugin's script, `../scripts/<name>` from here.

A run directory holds what one esp-skills run did: its status, its plan, the decisions it made and its outcome. `esp-recap`, resume and the pull request description read it back. Skills never write its JSON files by hand: they call `scripts/runs.mjs`, which checks the fields it needs before every write:

```bash
node "../scripts/runs.mjs" <command> --run-dir <path> [options]
```

## Location

- **Standalone run**: the top-level skill (for example `esp-ship`) runs `runs.mjs create <slug>`, which creates `<runs.root>/<YYYY-MM-DD>-<slug>` (a `-2`, `-3` suffix when the name is taken) and owns the run
- **Child skill**: the owner passes `--run-dir <path>` to the skills it calls (esp-plan, esp-review, esp-fix-review, esp-merge, esp-pr). `runs.mjs create --run-dir` finds the existing `run.json` and leaves it alone, so a child never assumes whether it owns the run
- **Parent and child runs**: `runs.mjs create --parent <dir>` links a run to the parent run in `<dir>` both ways: the child `run.json` `parent` gets the parent ID, and the parent `run.json` `children` gets one `{ id, path }` entry for the child (skipped when that ID is already listed). It also links an existing run, so a repeated create keeps one entry. A parent with no `run.json` exits 1 before anything is written for the child, and a child that already has another parent is refused. `runs.mjs update` never sets `parent`
- **Index**: `runs.mjs index` lists the runs under every root (`--root`, else `recap.roots` and `runs.root`), filtered by `--since`, `--until`, `--last`, `--repo`, `--status`, `--workflow` (the run owner, for example `esp-ralph` for a ralph loop) and `--risk`, with dates read from the directory names. It descends into the child runs nested in a run directory, `units/<id>` (the units of an `esp-orchestrate` run) and `tasks/<id>` (overseer tasks): a child inherits the date of its parent directory, and its `parent` is the child `run.json` value, else the parent ID

## Files

| File                             | Written by                                                                     | Content                                                                                                                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run.json`                       | `runs.mjs create`, `update`; `decision` and `ship.mjs record` raise `max_risk` | ID, type, title, owning workflow or skill, repository, base, branch, worktree, PR, `parent` and `children` (see Location), status, `max_risk`, `started_at`, `updated_at`, `ended_at`, models, budgets used (see Budgets) |
| `decisions.jsonl`                | `runs.mjs decision`, and the scripts that log their own choices                | One decision per line, append-only                                                                                                                                                                                        |
| `plan.md`, `plan.v<N>.md`        | esp-plan                                                                       | The plan (format 1, see [plan-format.md](./plan-format.md)); each amendment is a new version, logged as one decision                                                                                                      |
| `ship.json`                      | `ship.mjs` only                                                                | esp-ship state: track, phases, workspace, review gate, final gates, frozen config, `session_usage` and the `steps` list (`ship.mjs record <step>`)                                                                        |
| `state.json`                     | `ship.mjs milestone` only                                                      | Milestone loop state of the orchestrated track: the last verifier failures and progress lines for a retry, each milestone's `usage`, and `carried_failures`                                                               |
| `triage.json`                    | `ship.mjs triage --record`                                                     | Detected input kind, plan source and track                                                                                                                                                                                |
| `notes.md`                       | `runs.mjs notes --append`                                                      | Shared run notes and operator lines (see Notes)                                                                                                                                                                           |
| Review files                     | esp-review, esp-fix-review                                                     | Review findings and `fix-review.json` (handled comment IDs)                                                                                                                                                               |
| `config.snapshot.json`           | `ship.mjs init`, `orchestrate.mjs init`                                        | The frozen config of the run; a unit run started with `--parent-run` starts from the parent snapshot                                                                                                                      |
| `orchestrate.json`               | `orchestrate.mjs` only                                                         | esp-orchestrate state: request, settings, phase, one entry per unit (status, child session, run directory, pull request, merge commit, stop reason, housekeeping), the waits, the events and the queue                    |
| `graph.json`                     | `orchestrate.mjs intake --record`                                              | The task graph of an esp-orchestrate run: its units with their kind, repository, checkout, dependencies, files, resources and settings, written once per intake from the draft the skill writes, `graph.draft.json`       |
| `request.md`                     | esp-orchestrate                                                                | The request as the user gave it                                                                                                                                                                                           |
| `waits/<id>.json`                | `wait-for.mjs --state`                                                         | The clock of a unit wait (deadline, polls, status), so a restarted wait keeps its deadline; the wait output is saved next to it as `waits/<id>.out`                                                                       |
| `housekeep/<id>.json`            | esp-orchestrate                                                                | The `housekeep.mjs` output of a merged unit                                                                                                                                                                               |
| `reports/<id>.json`              | `orchestrate.mjs report`                                                       | The end report of the child of a unit: its status, pull request and summary, read by `orchestrate.mjs record`                                                                                                             |
| `units/<id>/`                    | esp-ship, with `--parent-run`, or the child of a unit                          | The run directory of each unit of an esp-orchestrate run: a full esp-ship run for a pull request unit, `result.md` for an investigation (see Location)                                                                    |
| `pr-body.md`, `pr-coverage.json` | The session, per [pr-description.md](./pr-description.md)                      | The pull request description, and the decision and follow-up keys it lists or leaves out, with the reason                                                                                                                 |
| `summary.md`                     | The owning skill, per [summary-template.md](./summary-template.md)             | Flat frontmatter and the run summary                                                                                                                                                                                      |

## Field Checks

The writers check only what readers rely on; unknown fields are allowed, so a writer can add one without changing the checks (`scripts/lib/run-files.mjs`):

- **`run.json`**: `id`, `type` (`skill` or `workflow`), `status` and `started_at` are required. `status` is one of `queued`, `running`, `paused`, `blocked`, `awaiting-human`, `halted`, `failed`, `canceled`, `done`, `merged`, `partial` (an esp-orchestrate run where some units landed and others stopped); `runs.mjs update` sets `ended_at` on the last six. `parent` is a non-empty string or null, and `children`, when present, is a list of `{ id, path }` entries (a run ID and a non-empty path)
- **Decision**: `id` (`D001`, `D002`, ... filled when missing), `at` (filled), `phase`, `source` (`agent`, `operator` or `policy`), `risk` (`low`, `medium`, `high`), `decision` and `rationale` are required; `alternatives`, `files` and `refs` are string lists, `commit` a SHA or null. esp-skills adds `x-esp-*` fields: `x-esp-class` (finding class), `x-esp-estimate` (triage file estimate), `x-esp-review-gate` (diff numbers), `x-esp-builder-reuse` (agent ID, model, tokens), `x-esp-escalation` (track switch trigger)
- **`summary.md` frontmatter**: `task`, `title` and `status` are required; `decisions`, `critical_findings` and `duration_minutes` are numbers

`runs.mjs check <file>` runs the same checks on a `run.json`, `decisions.jsonl` or `summary.md` (`--kind run|decision|summary` when the file name does not tell) and prints each error with its line and field.

## Notes

`notes.md` carries what one worker learned to the next one, and the user's corrections:

- **Agent line**: `- **<milestone>**: <text>`, appended with `runs.mjs notes --append <text> --milestone <id>`
- **Run-wide line**: `- **run**: <text>`, appended without `--milestone` (for example by a loop iteration)
- **Operator line**: `- **<scope>** (operator): <text>`, appended with `--from operator` by the session that received the user's message during a run. The next worker reads it first and applies it
- **Reading**: `runs.mjs notes --show [--milestone <id>]` includes the run-wide lines. Verifiers never read the notes, and the file is never committed

## Budgets

esp-ship measures the context and tokens of its agents from their Claude Code transcripts (other harnesses write none, and nothing is recorded):

- **`state.json`** `milestones.<id>.usage`: `builder` (`agent_id`, `continued`, `start_context`, `end_context`, `growth`, `peak_context`, `output_tokens`, `cache_read_tokens`, `minutes`), recorded by `milestone agent`, and `verifier` (the same totals), recorded by `milestone finish --verifier-agent-id`. `growth` is the context the milestone added to its builder: the learned reuse cost is its median
- **`ship.json`** `session_usage`: the main session's `context`, `peak_context` and `limit`, recorded by `next` and `milestone next` with `--session-id`
- **`run.json`** `budgets_used`: `peak_context.builder`, `peak_context.verifier`, `peak_context.session`, `output_tokens.builder`, `output_tokens.verifier` and `cache_read_tokens.builder`, each a number; `runs.mjs update --budget <name>=<n>` sets one

The esp-retro skill reads them, with the transcripts, to check a run against its context budget.

## Append Lock

Writers of `decisions.jsonl`, `notes.md` and `run.json` hold a lock file next to the target (`<file>.lock`, created with exclusive create, removed after the write; a lock older than 30 seconds is stale). Under the lock, the writer reads the line count, builds the entry (the next ID), checks it and appends one line. This keeps lines whole and IDs unique when several processes write to the same run. In a jsonl file, blank lines are only allowed at the end; `runs.mjs check` reports any other blank line.

## Script Help

- `scripts/runs.mjs --help`: every run directory command and option
- `scripts/ship.mjs --help`: esp-ship triage, tracks, phases, milestone state, gates, review and PR loops, step records and outcome
- `scripts/review.mjs --help`, `scripts/fix-review.mjs --help`, `scripts/wait-for-review.mjs --help`, `scripts/merge-ready.mjs --help`: the review, fix-review, wait and merge steps
- `scripts/recap.mjs --help`: esp-recap run selection, digests, risk report and Q&A sources
- `scripts/orchestrate.mjs --help`: esp-orchestrate state, intake, scheduling, child sessions, events, recording a unit (with its housekeeping), waits, the queue, resume and outcome
- `scripts/wait-for.mjs --help`: the command and pull request waits, with the persisted clock
- `scripts/housekeep.mjs --help`: the git housekeeping of a checkout after a merge
- `scripts/plan.mjs --help`: plan parsing, lint and amendment checks
- `scripts/gates.mjs --help`: the gate commands of a project (configured or detected) and the checks of a scope, with or without a run
- `scripts/config.mjs --help`: the config layers, and `--run-dir` for the frozen snapshot of a run
