# Workflow Performance

How the work moved through time: which session or iteration did what, how long it took, how it ended, and what was lost or redone.

## Timeline

Build one row per main session (one per loop iteration under an external runner) or per iteration subagent (under esp-ralph), in start order:

- **Window**: `start` and `end` from `collect`, in UTC
- **Work done**: the milestones or units it advanced, from `state.json` `progress`, the commits on the branch (`git log --since <start> --until <end>`) and the agent descriptions of its subagents
- **End reason**: one of
  - `answer`: the session ended on a final answer (`last_event: answer`)
  - `killed`: it stopped mid-work (`last_event` is `tool` or `tool_result`) and its duration matches a runner timeout
  - `api error`: its last event is an API error; name the error (`usage_limit_reached`, overloaded)
  - `cut`: it stopped mid-work with no timeout to explain it (a crash, a manual stop, or still running)

## Durations

- Report the minutes of each session and agent, and the wall time of the scope (first start to last end)
- Compare builder minutes per milestone with the milestone complexity: a `low` milestone that took longer than the median `medium` one needs a cause
- Compare a verifier's minutes with the time its gates need: a fast verifier is not a skipped one when the gates are fast (see [issue-investigation.md](issue-investigation.md))
- A session under one minute (`short_session`) did no work: usually an API error on its first call or an empty iteration

## Retries and Lost Work

- **Attempts**: a milestone with more than one attempt was retried; read its `last_failure` and the decisions around it
- **Killed agents**: a cut builder loses its context. Count the minutes and the context it had built, and check whether the next attempt picked up its uncommitted work or started over
- **Rebuild cost**: a fresh builder that resumes a killed one spends context rereading what the killed one knew; compare its growth with the milestone's other attempts
- **Burned iterations**: a run of short sessions after an API error means the runner kept starting iterations that could not work. Count them and the time until the limit reset

## Cost

- Output tokens and cache reads per group come from `stats`; split them by role to show where the tokens went (builders usually dominate)
- A recorded cost (from a runner, or a cost summary in the transcript) undercounts killed sessions, which record none: report it as a lower bound, with the number of sessions that have no record
- Cache reads dominate token volume in long sessions; context size and turn count drive them together
