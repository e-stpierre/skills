# Ralph Task: Work through the improvements backlog

**Repository**: /home/dev/repos/reports-app

## Source

`/home/dev/repos/reports-app/docs/tasks/improvements.md`: an improvements backlog. Its `## Progress Tracking` checklist lists every item in order (`- [ ] IMP-<NNN>: <title>`), and `## Tasks List` holds one `### IMP-<NNN>: <title>` section per item with its `**Status**`, problem, files to investigate and acceptance criteria. A `PR:` item in the checklist is a step, not a code change.

## Tracker

The document itself. An item is in progress when its `**Status**` is `In Progress`, and done when its box is checked and its `**Status**` is `Completed`. The document is tracked in git: its updates go in the item's commit.

## Unit

One item of the Progress Tracking checklist.

## Pick Rule

The first unchecked item of the checklist, in document order. An item whose details section is missing or has no acceptance criteria is blocked: add a question for the user and move on to the next one.

## Required Reading

1. The backlog's `## How to Use This File` section, and the item's details section in full.
2. `/home/dev/repos/reports-app/AGENTS.md` and `/home/dev/repos/reports-app/CLAUDE.md`.
3. The files the item lists under files to investigate, and their tests.

## Procedure

1. Work on the branch of the latest `Branch: <name>` run note, else `feature/improvements`. When it does not exist, create it from an up-to-date `main` with `esp-branch`. Otherwise check it out and pull.
2. Set the item's `**Status**` to `In Progress`, then fix it at its root cause, with a regression test when the code is testable. When the item names a hypothesis, confirm or disprove it first, and write the confirmed root cause and the files changed into the item's section.
3. Check every acceptance criterion the change meets (`- [x]`), then check the item's box and set its `**Status**` to `Completed`.
4. A `PR:` item: check its box and commit, run the finish checks, open the pull request with `esp-pr`, then create the next branch from the current one with `esp-branch`, as the item says, and record it in a `Branch: <name>` run note so the next iterations work there.

## Verify

The item's acceptance criteria, with `pnpm vitest run <the changed test files>` and `pnpm typecheck`. Leave the full suite and lint to the finish step and the `PR:` items.

## Commit

One commit per item with `esp-commit`, titled with the item's subject, not its ID, and holding the backlog update. Push the branch after each commit.

## Conventions

- Use `esp-branch`, `esp-commit` and `esp-pr` for every git operation
- Keep each item's details section under 100 lines
- Follow the repository's `AGENTS.md`

## Questions

The bar is high: add a question for the user to the item's section and to the run notes only when the fix would change a public API, a stored data format or an authentication flow. Then leave the item unchecked and move on to the next one. Decide everything else alone and log it as a decision.

## Completion

Every item of the checklist is checked, or unchecked with a question for the user, and the pull request of the last items is open.

## Finish

Run `pnpm test` and `pnpm lint`, fix what they report, then open the pull request with `esp-pr`. List the open questions in its description.
