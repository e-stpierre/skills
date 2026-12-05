# Ralph Task: Todo app sync, one pull request per milestone

**Repository**: /home/dev/repos/todo-app

## Source

`/home/dev/repos/todo-app/docs/plans/sync/00_todo-sync.md`: the plan index of the phase, with one milestone document per pull request in the same folder.

## Tracker

The Milestones checklist of the index: a milestone is done when its box is checked, which its pull request does in its first commit, so `main` shows it done once merged. A milestone is in progress when a run note says `Started: <nn>`. Its esp-ship run directory is recorded in a run note `Ship run: <nn> <path>`.

## Unit

One milestone document, delivered as one merged pull request by the esp-ship skill.

## Pick Rule

The first unchecked milestone of the checklist whose dependencies are checked.

## Required Reading

1. The plan index in full: its Decisions and Build Rules bind every milestone.
2. `/home/dev/repos/todo-app/AGENTS.md`.
3. The milestone document. esp-ship's builders read its required reading themselves.

## Procedure

1. Pull `main`. When a `Ship run: <nn>` note exists, run the esp-ship skill with `--resume --run-dir <path>`. Otherwise create the milestone's branch from `main` with `esp-branch`, check its box in the index as the first commit, then run the esp-ship skill on the milestone document with `--branch <branch>`, and record its run directory in a `Ship run: <nn>` note.
2. Act on esp-ship's reply: `done` records `Done: <nn>` with the pull request URL. `paused` (its session budget is spent) records `Paused: <nn>` and ends the iteration with `status: continue`: the next iteration resumes the same run. `needs-decision` or `halted` adds the question to Open Questions in the index, records it in a note, and ends with `status: blocked`.

## Verify

esp-ship verifies each task and runs the full gates before the push. Check only that the pull request is merged and `main` holds the checked box.

## Commit

esp-ship makes every commit of the milestone. The only commit of this loop is the checked box, first on each branch.

## Conventions

- Use `esp-branch` for the branch and the esp-ship skill for everything after it
- Follow the repository's `AGENTS.md`

## Questions

Only through Open Questions in the index, for a choice the plan's Decisions do not settle.

## Completion

Every milestone of the checklist is checked on `main`.

## Finish

None: the loop ends with the last merged milestone.
