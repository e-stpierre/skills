# Context Budget

The budget check answers one question: did every session and agent stay within the context budget, and will the current settings keep it there? The default budget is soft 300k (most sessions below it) and hard 400k (none above it); the user can name another.

## Peaks per Group

Start from `stats` in the `collect` output:

- **Groups**: main sessions, all subagents, and each subagent type (builder, verifier, iterator, reviewer). Report count, median, 90th percentile, max, and the counts above soft and hard
- **Verdict**: the hard rule is met when `above_hard` is 0 in every group; the soft rule when most sessions of each group stay below soft. Name every session above a threshold with its ID and peak
- **Baseline**: a peak means little alone. Run `collect` again over a wider window (`--since` 30 days back, with the same `--match`) and compare the medians: a group that moved by more than 20% needs a cause
- **Compactions**: one automatic compaction is normal: report the count, not an issue. An agent that compacted twice or more (`compacted_again`) had too much to do: name it and what to split. The peak of a compacted agent understates its demand: add its `dropped_tokens`

## Milestone Growth

For each esp-ship milestone, the growth is what building it cost in context:

- **Fresh builder**: end context minus start context, plus what compactions dropped (`usage.builder.growth`, with `compactions` and `dropped_tokens`). A run older than 0.21.0 has no `dropped_tokens`: its growth is too low for a builder that compacted. The start is the system prompt, the agent definition and the milestone prompt (often 10k to 20k)
- **Continued builder**: the same, from the context at hand-over (`usage.builder.start_context` when `continued` is true, or the `continuations` entry of the subagent in `collect`)
- **Compare** each growth with `ship.reuse.cost.<complexity>` from `config.snapshot.json`. The script flags `growth_above_cost`. An estimate below the measured growth lets a reused builder go past `ship.reuse.limit_tokens`: the worst case is `limit_tokens - cost + max growth`
- **Reuse decisions**: from `reuse_decisions`, check that each `used` matches the measured context of that agent (`used_source: transcript`), and that no reused builder ended above `limit_tokens`

## Main Session

The main session supervises every milestone, so it grows with each one:

- Read its peak and its compactions from its transcript (`collect`): esp-ship sets no limit on it, and automatic compaction handles a long run
- A main session that builds inline (no subagents) carries the whole task: compare it with the builder group, not with orchestrators that delegate
- A loop iteration that supervises several milestones grows by roughly the same amount per milestone: estimate where the next one would end

## What to Recommend

Name the key and the value, from the measured numbers:

- **`ship.reuse.cost.<complexity>`**: set it near the 90th percentile of the measured growth for that complexity
- **`ship.reuse.limit_tokens`**: keep `limit_tokens + max growth - cost` below the soft budget, or lower the limit until it is
- **Prompt scope**: when one iteration or one milestone compacted twice or more, split it (smaller milestones, one milestone per iteration)
- **Output caps**: when Bash output drives growth (see [issue-investigation.md](issue-investigation.md)), cap command output in the builder's prompt
