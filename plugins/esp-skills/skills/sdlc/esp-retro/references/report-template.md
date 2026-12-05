# Report Template

The retro report is plain markdown with no frontmatter. Keep it short: a section the focus does not call for is left out, a table holds only the rows worth reading, and every number carries its session, agent or milestone ID.

## Rules

- **Budget verdict first**: one bullet per rule, each with a status marker: 🟢 met with margin, 🟡 met by luck or with a caveat, 🟠 at risk under the current settings, 🔴 broken
- **Numbers**: tokens as `238.8k` or `17.0M`, minutes with one decimal, session and agent IDs shortened to 8 characters
- **Issues**: numbered, the most costly first, each with its cause and cost (see [issue-investigation.md](issue-investigation.md))
- **Improvement tasks**: a checklist ordered by impact on the budget and on lost work. Each task names what to change, where (a config key, a prompt, a runner setting) and to what value. A task carried from the previous retro keeps its wording; a fixed one is checked and marked fixed

## Template

```markdown
# Retro - [Run or Scope Name]

## Scope

[What was read: the run directories, the session window, the number of main sessions and subagents, and the state of the run at the time (finished, or still running and at which step).] The budget: most sessions below [soft], none above [hard]. Context is the input plus output of an agent's latest model call.

Sources:

- Run directory: `[path]` (`run.json`, `state.json`, `decisions.jsonl`)
- Transcripts: `[config]/projects/[project]/[session].jsonl` and their subagents
- [Loop runner log and config, when one drove the run]

## Budget Verdict

- 🟢 **Never above [hard]**: met. The largest session peaked at [peak] ([agent], [ID]).
- 🟢 **Mostly below [soft]**: met. [N of M] sessions stayed below [soft].
- 🟡 **[A rule met for the wrong reason]**: [for example, a timeout killed the builder before it passed the reuse limit.]
- 🟠 **[A risk under the current settings]**: [the worst case the settings allow, with the arithmetic.]

## History Baseline

| Group     | Sessions | Median peak | p90 | Max | Above soft | Above hard |
| --------- | -------- | ----------- | --- | --- | ---------- | ---------- |
| Main      |          |             |     |     |            |            |
| Subagents |          |             |     |     |            |            |
| [Type]    |          |             |     |     |            |            |

[One paragraph: how this run compares with the baseline window, and what moved.]

## Timeline

| Session or iteration | ID  | Window (UTC) | End | Work done |
| -------------------- | --- | ------------ | --- | --------- |
|                      |     |              |     |           |

## Per-Agent Stats

| Session | Agent | Work | Model | Minutes | Turns | Peak context | Output | Cache reads | Finished |
| ------- | ----- | ---- | ----- | ------- | ----- | ------------ | ------ | ----------- | -------- |
|         |       |      |       |         |       |              |        |             |          |

Totals: [output tokens], [cache reads]; [role] accounts for [share] of the output.

### Context Cost per Milestone

| Milestone | Builder | Start | Peak | Growth | Estimate | Notes |
| --------- | ------- | ----- | ---- | ------ | -------- | ----- |
|           |         |       |      |        |          |       |

[One paragraph: the measured growth against `ship.reuse.cost.<complexity>`.]

## Issues

### 1. [Issue Title]

[What happened, with numbers and IDs. The cause. The cost. What worked.]

## Improvement Tasks

- [ ] **[Imperative task title].** [What to change, where, and to what value, with the measured number that justifies it.]
```
