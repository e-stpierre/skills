# Data Sources

Where each input of a retro lives, what "context" means, and the traps in the data. `retro.mjs collect` reads most of it; open a file directly when a flag needs more than the script output.

## Claude Code Transcripts

Claude Code writes one JSONL transcript per main session and per subagent while they run. `<config>` is `CLAUDE_CONFIG_DIR`, else `~/.claude`, and `<project>` is the absolute project path with every non-alphanumeric character replaced by `-`:

- **Main session**: `<config>/projects/<project>/<session>.jsonl`. The first user line is the prompt that started it: a loop runner's iteration prompt, or the user's request
- **Subagent**: `<config>/projects/<project>/<session>/subagents/agent-<id>.jsonl`, one per agent the session started
- **Subagent metadata**: `agent-<id>.meta.json` beside it, with `agentType`, `description`, `model`, and `finished: true` once the agent returned. An agent with no `finished` flag was cut off, or is still running, unless its transcript ends on a delivered report
- **Records**: each `assistant` line carries the `usage` of its model call and its content blocks (`text`, `tool_use`); each `user` line carries a prompt or `tool_result` blocks (`is_error` on a failed call). An `assistant` line with `isApiErrorMessage` is an API error (a usage limit, an overload). A `system` line with subtype `compact_boundary` marks a compaction
- **Report of a subagent**: a subagent delivers its report with the `SubagentHandback` tool, so the transcript of a finished one ends on that tool's result (`last_event: handback`), or on a few closing words after it
- **First lines of a subagent**: they carry the time the session started its first subagent, which can be an hour early. `start` and `minutes` count from the first `assistant` line
- **Streamed messages**: one model call can span several `assistant` lines with the same `message.id`; it counts once, with its largest output

Other harnesses write no such files: the retro then covers the run directories only.

## esp-skills Run Directories

A run directory (`<runs.root>/<YYYY-MM-DD>-<slug>`, see [run-directory.md](../../../../references/run-directory.md)) holds:

- **`run.json`**: `started_at`, `updated_at`, `ended_at` (the window), `repo`, `worktree`, `branch`, `status`, and `budgets_used` (peak context, output tokens and cache reads per role when esp-ship recorded them)
- **`state.json`**: one entry per milestone with `complexity`, `status`, `attempts`, the builder `reuse` decision, `usage` (builder: start, end, peak context, growth, output, cache reads, minutes, `continued`; verifier: peak, output, minutes; `earlier` keeps the usage of the agents a retry replaced) and `progress` lines; `carried_failures` lists gate failures carried from one milestone to the next
- **`ship.json`**: the track, the workspace, and `session_usage` (the main session context the run last measured, against its limit)
- **`config.snapshot.json`**: the frozen config, with `ship.reuse` (`limit_tokens`, `cost.<complexity>`) and `ship.session` (`limit_tokens`)
- **`decisions.jsonl`**: one decision per line; builder reuse decisions carry `x-esp-builder-reuse` (agent ID, model, used tokens, cost, limit)
- **`notes.md`**: what the builders learned, and the operator's corrections

An esp-ralph loop runs inside the session that launched it: each iteration is a subagent of that session, so its iterations appear under one main session. An esp-orchestrate run holds one esp-ship run per unit under `units/<id>/`: pass each unit as its own `--run-dir` to see its milestones.

## External Loop Runners

A loop runner outside esp-skills starts one main session per iteration. Its own files hold what the transcripts cannot:

- **Configuration**: the iteration timeout and the iteration limit. An iteration that lasted exactly the timeout was killed by it
- **Log**: one line per iteration start and end, and the reason of a failed iteration. When the reason is empty, infer it from the duration and from the last transcript line
- **Prompt**: a marker that appears in every iteration's first prompt; pass it to `--match`

## Context

The context of a model call is its input (uncached input, cache reads and cache writes) plus its output: what the agent holds in its window after the call. A session's peak context is the figure a budget applies to. It is the same figure esp-ship measures for builder reuse (`used_source: transcript`). Cache reads are a token cost, not a context size: a session re-reads its whole context on every call, so cache reads grow with turns times context.

## Gotchas

- **Killed sessions record no cost**: a session killed by a timeout writes no final cost or usage summary. Report any recorded cost as a lower bound, and count the sessions that have none
- **Hand-over to a finished subagent**: a message sent to a subagent that already returned runs it again in the background. If the session is killed meanwhile, that work is lost, but the `finished` flag of its earlier work can remain: the script flags an agent that was handed new work after its last report and never reported again
- **Reports inside a running loop**: an untracked file written into the working tree of a running loop can be swept into the next commit. Write the report into the run directory or outside the working tree while a loop runs
- **Live sessions**: the session running the retro, and any running loop, appear in the scope with a cut end reason. Say so rather than flag them
- **Clock**: transcript timestamps are UTC; run directory dates are local
