# Talking to the Owner

How this session asks the owner, pushes, understands the owner's messages and reports status. The owner reads on a phone screen and answers in a few words, so every message is short and every answer is one line. Paths are relative to this file. `orchestrate.mjs` is `node "../../../../scripts/orchestrate.mjs"` and `runs.mjs` is `node "../../../../scripts/runs.mjs"`, both with `--run-dir <run-dir>`.

## Questions

A question comes from a queue item (`queue add`, or a child's item) that `decide` sent to the owner (`ask-and-apply` or `ask-and-wait`), a `response.action` of `ask-owner`, or a critical stop. `brief` lists the questions waiting for the owner, each with its `AO-<n>`.

**Never use the session's question tool.** It holds the turn open until the answer, and the run stops handling events meanwhile. Write the question as plain text, send the push, and go on with the loop.

Each question has, in this order:

1. **Its number**: `Q<n>`, counted in this run, with its `AO-<n>` in parentheses the first time
2. **One sentence of context**: what happened and which unit it touches
3. **Lettered options**, the recommended one first and marked `(recommended)`. At most four
4. **The default already applied**: `Applied meanwhile: a`. With `ask-and-wait` there is none: say `Nothing applied; <unit> waits`
5. **What depends on it**: the units that wait or that build on the default

Several questions are sent together in one message, one block each, with one push for the batch. Never send a question already asked and unanswered: `brief` shows it as waiting.

Keep each block under about six lines. Details (logs, diff, pull request) are a link, never pasted.

```markdown
**Q2** (AO-4) Payments (04) needs a key: keep the sandbox keys or switch to live?
a) keep sandbox (recommended)
b) switch to live
Applied meanwhile: a. Depends on it: 04, and 05 which reads its config.
```

## Pushes

Send a push with `PushNotification` only for the kinds in `orchestrate.notify` (default `question`, `critical`, `finished`):

- **`question`**: a question the owner has to answer. One push per batch of questions. A child that waits on a permission prompt counts as one: `Action needed: unit 04 waits on a permission prompt (git push). Open it on the PC - bakery-storefront`. So does a refused merge: `Action needed: auto mode refused to merge PR 27. Merge it on GitHub, or answer in worker W1 - bakery-storefront`
- **`critical`**: a critical stop (`critical add` prints the push text to use)
- **`finished`**: the end of the run (step 9 of the skill)

Rules for the text: under 200 characters, starting with what is needed, then where. No Markdown, no ID without its meaning. Count the characters before sending, and cut the context first.

- `Answer Q2: keep sandbox payment keys or switch to live? (a applied) - bakery-storefront`
- `Action needed: billing failed on acme/bakery, CI blocked for 04 and 05. Fix it, runs resume itself`
- `Done: 5 of 6 milestones merged, 04 waits for Q2`

A kind outside `orchestrate.notify` gets no push: the message in this session is enough. A push is lost when Remote Control is off: the question still waits in the session, and the start message already warned about it.

## Messages from the Owner

A message of the owner is handled at step 2 of the turn it starts, after `brief` and before the events. One message may hold several of these: handle each one, and log the decisions. Read what is reachable from `brief` first, never from earlier turns.

| The owner writes                                    | Record it with                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Reaches                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| An answer: `Q2 b`, `b`, `yes`, a sentence           | `answer --item <AO-n> --option <letter>` and/or `--answer <text>`. A bare letter with one question waiting is that question. With several, ask                                                                                                                                                                                                                                                                                                                              | The units the item touches: see below                                                                                        |
| A correction: `use the new API, not v1`             | `runs.mjs notes --append <text> --from operator`, then the `message` or a `unit add` of the response, when a unit already ran on the old way                                                                                                                                                                                                                                                                                                                                | A running unit gets a message through its worker (`SendMessage`); a pending one reads the note; a merged one gets a fix unit |
| A change of priority: `do 05 before 03`             | `runs.mjs notes --append <text> --from operator` and a `runs.mjs decision`. The graph order and `--only` are not changed: start in the new order                                                                                                                                                                                                                                                                                                                            | The units not started, when the schedule allows them (`schedule` says why not); running children are not touched             |
| A change of autonomy or limits: `ask me everything` | `runs.mjs notes --append <text> --from operator` and a `runs.mjs decision`. Apply the new level in each later `decide` (`--importance`) and question. A lifted usage limit with no reset time: `limit clear`                                                                                                                                                                                                                                                                | Later decisions of the run and the open queue items; units already running keep their instructions                           |
| `pause`                                             | Start nothing: log a `runs.mjs decision`, then follow the Pause rules below                                                                                                                                                                                                                                                                                                                                                                                                 | No new unit starts; running children and their workers are untouched                                                         |
| `resume`, `go`                                      | Log a decision, then step 3 of the loop: the `start` actions of the brief                                                                                                                                                                                                                                                                                                                                                                                                   | The units held by the pause                                                                                                  |
| `stop`                                              | Log a decision and write it into the notes (`runs.mjs notes --append "stopped by the owner: start nothing, end the run with the status canceled once no child runs" --from operator --milestone orchestrator`). Start nothing new; let the running children finish, then step 9 of the skill with the run status `canceled` once `brief` shows no running child (`outcome` stays `running` while units are pending). `child stop <unit>` only when asked to stop a unit now | Running children finish; no unit starts, no retry, no recovery                                                               |
| A new task: `also fix the date format`              | `unit add <id> --kind fix\|investigate --brief <text>`, or `queue add --unit orchestrator --kind idea --title <text>` when it is not for this run                                                                                                                                                                                                                                                                                                                           | The new unit; it blocks nothing unless `--blocks` names a unit                                                               |

An approval of a refused merge (`merge-denied`) written here is none of these: it cannot reach the child. Give the ways of [recovery.md](recovery.md) again.

A message that fits none of these is a question from the owner: answer it from `brief`, `show` or `outcome`, and change nothing.

### Applying an Answer

`answer` records it and prints `where` and `units`, one of these for each unit the item touches:

- **`note`**: the unit has not started: its brief takes the note. Nothing else to do
- **`message`**: the unit is running: send the answer to its child (through the worker with `SendMessage`, or `child open <unit>` for a background child), in one sentence
- **`correction`**: the unit already landed with another choice: `unit add <id> --kind fix --brief <text>`, then it follows the normal loop
- **`none`**: the work already follows the answer. Say so

An answer that equals the default only closes the item. One that differs applies where the work stands, as above, and is logged by `answer` itself. For an `ask-and-wait` item, the unit starts again once the answer is recorded.

### Pause

`pause` is handled by this session alone: there is no script switch. Until the owner resumes, every turn runs `brief` and the events as usual, so `record` and `answer` keep the files right, but step 3 of the loop starts no unit, no retry and no worker clear. A paused unit keeps its worker. Write the pause into the notes (`runs.mjs notes --append "paused by the owner until told" --from operator`), so a compaction or a resume still sees it, and re-read the notes (`runs.mjs notes --show`) when a turn starts. A stop is written and re-read the same way (see the `stop` row above), so it outlives a compaction or a resume too. Say what keeps running: the children already started finish their work.

## Status on Request

When the owner asks how it goes, run `brief` and answer in at most six lines, never the brief itself:

1. Progress: `<landed> of <total> landed, <n> running`
2. What runs: each running unit with its title and one word of state
3. What waits for the owner: each `Q<n>` and its default
4. What is stuck or held, and why in a few words
5. What is next
6. A pause, or a stop in progress, when there is one

Use `outcome` instead for a question about the whole result, and `show` for a unit's detail.

## Example

Run `bakery-storefront`, `ask-important`, three units running.

Turn 1: unit 04 raises a choice it cannot settle, and `decide --item AO-4 --importance product` answers `ask-and-apply`. This session applies the default and sends:

```markdown
**Q2** (AO-4) Payments (04) found live and sandbox keys: which does the checkout use?
a) sandbox (recommended)
b) live
Applied meanwhile: a. Depends on it: 04 and 05 (reads its config).
```

Then the push: `Answer Q2: payments use sandbox or live keys? (a applied) - bakery-storefront` (87 characters). The turn ends with the background `wait`.

Turn 2, an hour later, the owner writes `Q2 b`. `brief` shows 04 still running and AO-4 waiting. This session runs `answer --item AO-4 --option b`, which prints `where: message` for 04 and `note` for 05 (not started). It sends 04's child: `Q2 answered b: use the live keys, not the sandbox ones.` and replies `Q2 b recorded: 04 told, 05 will read it.` The decision is logged by `answer`.

Turn 3, the owner writes `pause`. This session logs a decision, appends `paused by the owner until told` to the notes (`--from operator`), and replies: `Paused. 03 and 04 finish what they run; nothing new starts, 05 waits.` The loop still handles each event and starts nothing.

Turn 4, the owner writes `status`. This session runs `brief` and replies:

```markdown
3 of 6 landed, 2 running (03, 04), paused by you.
Waiting for you: nothing (Q2 answered).
Held: 05 (paused).
Next: resume to start 05.
Look at 03: `claude attach a1b2c3d4`, `claude logs a1b2c3d4` or `claude --desktop --resume <session ID>`
Look at 04: `claude attach e5f6a7b8`, `claude logs e5f6a7b8` or `claude --desktop --resume <session ID>`
```

Then `go`: this session notes the resume, logs a decision and starts what the brief offers.
