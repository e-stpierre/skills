# Issue Investigation

How to find the cause of each flag kind. Read the transcript behind a flag in slices: find the line by timestamp or tool ID with a short `node -e` script, then read a few lines around it. Every issue in the report names its session or agent ID and its cause.

## Flag Kinds

- **`above_soft`, `above_hard`**: find what grew the context. List the agent's tool calls with the size of each result; large Bash outputs, whole-file reads and repeated reads of the same file are the usual causes. Check whether the agent was continued (`continuations`): a reused builder starts high
- **`growth_above_cost`**: compare the milestone's growth with the other milestones of the same complexity. When most exceed the estimate, the estimate is wrong (see [context-budget.md](context-budget.md)); when one does, read what that builder did differently
- **`compacted_again`**: the agent compacted twice or more. Find what filled its context (a search with no limit, several layers in one milestone, whole-file reads) and recommend the split. One compaction raises no flag
- **`cut_subagent`**: find what ended it. When the main session ended at the same minute, the session was killed and took the agent with it. When the main session went on, look for a hand-over (`SendMessage` to an agent that had returned) or a stop. Report the minutes and context lost
- **`usage_limit`, `api_error`**: read the error text (`--errors`). A usage limit names its reset time: count the iterations or sessions that started before it and failed at once. An overload is transient: check whether the session retried or ended
- **`short_session`**: read its only lines. Usually an API error on the first call, or an iteration that found nothing to do
- **`probe_files`**: find which agent wrote each `zz-*` file (search the transcripts for its name) and whether that agent was cut before it cleaned up. Check that no commit on the branch contains a probe

## Other Signals

- **Tool errors**: group them by tool and cause (permission denied, a bad path, a failed command, a rejected write). Report whether each was recovered. A repeated error is an environment or prompt issue, not bad luck
- **Bash-heavy builders**: a `bash_share` above 0.8 means the builder reads and edits files through the shell. Shell output enters the context uncapped, and shell edits can change line endings. Recommend steering file reads and edits to the harness's file tools and capping command output
- **A doubted verifier**: when the main session re-ran the gates after a verifier, read the verifier's transcript. If it ran every gate, the doubt was false: report the gate times so the next session does not repeat it
- **Carried failures**: from `carried_failures`, check how many milestones each failure rode through and whether the gates of those milestones could have caught it. A failure carried for several milestones points at a gate scope that is too narrow
- **Reuse decisions**: a decision whose `used_source` is `reported` had no transcript: its number is the agent's own estimate, not a measurement
- **Compactions**: a compaction drops detail from the agent's window. Check whether the agent redid work after it

## Writing the Issue

One subsection per issue, numbered, with:

- What happened, with the numbers and IDs
- The cause, or "unexplained" with what was checked
- The cost: minutes, context, iterations or tokens lost
- What worked: a recovery that held is worth one sentence
