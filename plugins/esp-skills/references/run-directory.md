# Run Directory

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command. A script named `scripts/<name>` (or a bare `<name>.mjs`) is the plugin's script, `../scripts/<name>` from here.

A run directory holds what one esp-skills run did: its status, its plan, the decisions it made and its outcome. `esp-recap`, resume and the pull request description read it back. Skills never write its JSON files by hand: they call `scripts/runs.mjs`, which checks the fields it needs before every write:

```bash
node "../scripts/runs.mjs" <command> --run-dir <path> [options]
```

## Location

Runs and task worktrees are grouped per repository, and the config file stays at the root:

- `~/.esp-skills/config.json`
- `~/.esp-skills/<repo>/runs/<YYYY-MM-DD>-<slug>` (`runs.root`, default `~/.esp-skills/{repo}/runs`)
- `~/.esp-skills/<repo>/worktrees/<name>` (`worktrees.root`, default `~/.esp-skills/{repo}/worktrees`)

`{repo}` in `runs.root`, `worktrees.root` and `recap.roots` stands for the name of the repository: the last segment of its `origin` URL without `.git`, else the directory name of its main checkout, so a linked worktree has the same name. It is lowercase, with every character outside `a-z0-9._-` replaced by `-`, and `no-repo` outside a git repository. Repositories with the same name share a directory, and `repo` in `run.json` tells their runs apart. A root without `{repo}` is used as it is. The config and its frozen snapshot keep the placeholder, so to get the resolved `runs_root` and `worktrees_root` of a repository, run:

```bash
node "../scripts/runs.mjs" root --project-dir <repo-root>
```

The commands that read across repositories (`runs.mjs index`, `recap.mjs`, `orchestrate.mjs health`) cover the runs of every repository. With a `{repo}` root, the old locations from before the placeholder are still used: runs in `~/.esp-skills/runs` are read, and worktrees in `~/.esp-skills/worktrees` are cleaned up. Nothing is moved.

- **Standalone run**: the top-level skill (for example `esp-ship`) runs `runs.mjs create <slug>`, which creates `<runs.root>/<YYYY-MM-DD>-<slug>` (a `-2`, `-3` suffix when the name is taken) and owns the run
- **Child skill**: the owner passes `--run-dir <path>` to the skills it calls (esp-plan, esp-review, esp-fix-review, esp-merge, esp-pr). `runs.mjs create --run-dir` finds the existing `run.json` and leaves it alone, so a child never assumes whether it owns the run
- **Parent and child runs**: `runs.mjs create --parent <dir>` links a run to the parent run in `<dir>` both ways: the child `run.json` `parent` gets the parent ID, and the parent `run.json` `children` gets one `{ id, path }` entry for the child (skipped when that ID is already listed). It also links an existing run, so a repeated create keeps one entry. A parent with no `run.json` exits 1 before anything is written for the child, and a child that already has another parent is refused. `runs.mjs update` never sets `parent`
- **Epic units**: the unit of an epic keeps its fixed esp-ship run, `<runs.root>/<epic-slug>-<NN>`, outside the `esp-orchestrate` run, so the ralph loop and the orchestrator can each continue it. Its child starts esp-ship with `--parent-run`, which links it to the `esp-orchestrate` run like `create --parent`
- **Index**: `runs.mjs index` lists the runs under every root (`--root`, else `recap.roots` and `runs.root`), filtered by `--since`, `--until`, `--last`, `--repo`, `--status`, `--workflow` (the run owner, for example `esp-ralph` for a ralph loop) and `--risk`, with dates read from the directory names. It descends into the child runs of a run: those nested in its directory, `units/<id>` (the units of an `esp-orchestrate` run) and `tasks/<id>` (overseer tasks), and those its `run.json` `children` lists elsewhere (the epic units). A child inherits the date of its parent directory, its `parent` is the child `run.json` value, else the parent ID, and its `parent_path` is the parent directory. A listed child whose own directory name is dated is listed once, as a top-level run at its own date

## Files

| File                             | Written by                                                                     | Content                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run.json`                       | `runs.mjs create`, `update`; `decision` and `ship.mjs record` raise `max_risk` | ID, type, title, owning workflow or skill, repository, base, branch, worktree, PR, `parent` and `children` (see Location), status, `max_risk`, `started_at`, `updated_at`, `ended_at`, models, budgets used (see Budgets)                                                                                                                               |
| `decisions.jsonl`                | `runs.mjs decision`, and the scripts that log their own choices                | One decision per line, append-only                                                                                                                                                                                                                                                                                                                      |
| `plan.md`, `plan.v<N>.md`        | esp-plan                                                                       | The plan (format 1, see [plan-format.md](./plan-format.md)); each amendment is a new version, logged as one decision                                                                                                                                                                                                                                    |
| `ship.json`                      | `ship.mjs` only                                                                | esp-ship state: track, phases, workspace, review gate, final gates, frozen config, the `steps` list (`ship.mjs record <step>`), `final` (the commits and files of the run, kept before the cleanup) and `cleanup`                                                                                                                                       |
| `../../open-failures.json`       | `ship.mjs outcome`, `milestone carry`, `open-failures`                         | One file per repository, beside its `runs/`: the checks a run left failing, with their command, reason and the runs that met them. The next run imports them                                                                                                                                                                                            |
| `state.json`                     | `ship.mjs milestone` only                                                      | Milestone loop state of the orchestrated track: the last verifier failures and progress lines for a retry, each milestone's `usage`, `carried_failures`, and `task_worktrees` (the branch and worktree of each parallel task that did not land yet)                                                                                                     |
| `triage.json`                    | `ship.mjs triage --record`                                                     | Detected input kind, plan source and track                                                                                                                                                                                                                                                                                                              |
| `notes.md`                       | `runs.mjs notes --append`                                                      | Shared run notes and operator lines (see Notes)                                                                                                                                                                                                                                                                                                         |
| Review files                     | esp-review, esp-fix-review                                                     | Review findings and `fix-review.json` (handled comment IDs)                                                                                                                                                                                                                                                                                             |
| `config.snapshot.json`           | `ship.mjs init`, `orchestrate.mjs init`                                        | The frozen config of the run; a unit run started with `--parent-run` starts from the parent snapshot                                                                                                                                                                                                                                                    |
| `orchestrate.json`               | `orchestrate.mjs` only                                                         | esp-orchestrate state: request, project directory, settings, phase, one entry per unit (status, child session, run directory, pull request, merge commit, recoveries, stop reason, housekeeping), the waits, the usage limit, the critical stops and the Desktop worker pool (`pool.workers`: per worker its session, worktree, model, status and unit) |
| `graph.json`                     | `orchestrate.mjs intake --record`                                              | The task graph of an esp-orchestrate run: its units with their kind, repository, checkout, dependencies, files, resources and settings, written once per intake from the draft the skill writes, `graph.draft.json`                                                                                                                                     |
| `queue.jsonl`                    | `orchestrate.mjs queue`, `decide`, `answer`                                    | The Ask Orchestrator queue, one item per line in its current state (`waiting`, `open`, `deferred`, `resolved`), with its options, the default applied and the answer                                                                                                                                                                                    |
| `ask-orchestrator.md`            | `orchestrate.mjs`, with each queue change                                      | The same queue for a reader, regenerated under the `queue.jsonl` lock                                                                                                                                                                                                                                                                                   |
| `events.jsonl`                   | `orchestrate.mjs wait`, `events done`                                          | What happened in the run (report, queue, child gone, permission, quiet, usage limit, ...), saved before the session hears of it, each `handled` once `events done` marks it                                                                                                                                                                             |
| `event-wait.json`                | `orchestrate.mjs wait`                                                         | The wait that owns the run and its source failures: a newer wait takes it over                                                                                                                                                                                                                                                                          |
| `health.json`                    | `orchestrate.mjs health`                                                       | The stall already reported to the owner, so each one is alerted once; removed when the orchestrator works again                                                                                                                                                                                                                                         |
| `orchestrator-lock.json`         | `orchestrate.mjs lock`, `resume`                                               | The session that orchestrates the run. An epic also has `<runs.root>/.locks/epic-<slug>.json`, which the ralph loop checks                                                                                                                                                                                                                              |
| `briefs/<id>.md`                 | `orchestrate.mjs child start`                                                  | The brief each child of a unit was started with                                                                                                                                                                                                                                                                                                         |
| `child-settings.json`            | `orchestrate.mjs child start`                                                  | The settings a background child starts with (no isolation of its own, so it works in the unit's worktree)                                                                                                                                                                                                                                               |
| `request.md`                     | esp-orchestrate                                                                | The request as the user gave it                                                                                                                                                                                                                                                                                                                         |
| `waits/<id>.json`                | `wait-for.mjs --state`, `release.mjs --state`                                  | The clock of a unit wait (deadline, polls, status), so a restarted wait keeps its deadline; the wait output is saved next to it as `waits/<id>.out`                                                                                                                                                                                                     |
| `housekeep/<id>.json`            | esp-orchestrate                                                                | The `housekeep.mjs` output of a merged unit                                                                                                                                                                                                                                                                                                             |
| `reports/<id>.json`              | `orchestrate.mjs report`                                                       | The end report of the child of a unit: its status, pull request and summary, read by `orchestrate.mjs record`                                                                                                                                                                                                                                           |
| `units/<id>/`                    | esp-ship, with `--parent-run`, or the child of a unit                          | The run directory of each unit of an esp-orchestrate run that has no fixed one: a full esp-ship run for a pull request unit, `result.md` for an investigation. An epic unit runs in `<runs.root>/<epic-slug>-<NN>` instead (see Location)                                                                                                               |
| `pr-body.md`, `pr-coverage.json` | The session, per [pr-description.md](./pr-description.md)                      | The pull request description, and the decision and follow-up keys it lists or leaves out, with the reason                                                                                                                                                                                                                                               |
| `summary.md`                     | The owning skill, per [summary-template.md](./summary-template.md)             | Flat frontmatter and the run summary                                                                                                                                                                                                                                                                                                                    |

## Retention

Only the esp-cleanup skill (`scripts/cleanup.mjs`) deletes run files, for the runs of every repository. Both ages count from the end of the run (`ended_at`), and `0` keeps forever:

- **`runs.heavy_retention_days`** (`14`): everything but the base files is deleted. The base files are `run.json`, `ship.json`, `state.json`, `triage.json`, `orchestrate.json`, `graph.json`, `config.snapshot.json`, `decisions.jsonl`, `queue.jsonl`, `summary.md`, `notes.md`, `request.md`, `result.md`, `ask-orchestrator.md`, the plan versions and `review-<N>.json` and `.md`, in the run and in its `units/<id>` and `tasks/<id>`
- **`runs.retention_days`** (`365`): the whole run directory is deleted

A run is kept whole while it, one of its child runs or its parent is not finished.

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
- **`run.json`** `budgets_used`: `peak_context.builder`, `peak_context.verifier`, `output_tokens.builder`, `output_tokens.verifier` and `cache_read_tokens.builder`, each a number; `runs.mjs update --budget <name>=<n>` sets one

The esp-retro skill reads them, with the transcripts, to check a run against its context budget.

## Append Lock

Writers of `decisions.jsonl`, `notes.md` and `run.json` hold a lock file next to the target (`<file>.lock`, created with exclusive create, removed after the write; a lock older than 30 seconds is stale). Under the lock, the writer reads the line count, builds the entry (the next ID), checks it and appends one line. This keeps lines whole and IDs unique when several processes write to the same run. In a jsonl file, blank lines are only allowed at the end; `runs.mjs check` reports any other blank line.

## Script Help

- `scripts/runs.mjs --help`: every run directory command and option
- `scripts/ship.mjs --help`: esp-ship triage, tracks, phases, milestone state, gates, review and PR loops, step records and outcome
- `scripts/review.mjs --help`, `scripts/fix-review.mjs --help`, `scripts/wait-for-review.mjs --help`, `scripts/merge-ready.mjs --help`: the review, fix-review, wait and merge steps
- `scripts/recap.mjs --help`: esp-recap run selection, digests, risk report and Q&A sources
- `scripts/cleanup.mjs --help`: the deletion of old run files
- `scripts/orchestrate.mjs --help`: esp-orchestrate state, intake, scheduling, child sessions, events, recording a unit (with its housekeeping), waits, the queue, resume and outcome
- `scripts/wait-for.mjs --help`: the command and pull request waits, with the persisted clock
- `scripts/housekeep.mjs --help`: the git housekeeping of a checkout after a merge
- `scripts/plan.mjs --help`: plan parsing, lint and amendment checks
- `scripts/gates.mjs --help`: the gate commands of a project (configured or detected) and the checks of a scope, with or without a run
- `scripts/config.mjs --help`: the config layers, and `--run-dir` for the frozen snapshot of a run
