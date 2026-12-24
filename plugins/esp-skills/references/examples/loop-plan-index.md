# Todo App Sync

Adds offline editing and server sync to the todo app. The phase ends when two devices edit the same list offline and both converge after they reconnect.

## How This Plan Is Organized

- **One milestone is one unit and one pull request**: the number prefix is the order, every milestone leaves the app runnable, and each document names its branch
- **Every milestone document has the same shape**: required reading, technical decisions, the task list, then one section per task with its requirements and acceptance criteria
- **Task IDs** are `T<n>` inside a milestone `M<n>`. They appear in this plan, commit titles and pull request descriptions, never in code or comments

### Working a Milestone

1. Create the document's branch from the latest `main`, once every milestone it needs is merged
2. Deliver it with the esp-ship skill: each task becomes one verified commit
3. The full gates run once before the push: `pnpm check`, `pnpm typecheck`, `pnpm test`
4. One bot review round, then the merge. A milestone that halts stops the loop and adds an entry to [Open Questions](#open-questions)

## Branches and Pull Requests

- One branch per milestone, named in its document, never reused
- A milestone starts once every milestone it needs is merged, as its `(needs ...)` row says
- Never merge with a failing check or a dismissed review

## Milestones

- [x] 01 Local store: `01_local-store.md`
- [ ] 02 Sync protocol: `02_sync-protocol.md` (needs 01)
- [ ] 03 Conflict resolution: `03_conflict-resolution.md` (needs 02)
- [ ] 04 Offline indicator: `04_offline-indicator.md` (needs 01)

### Milestone Map

Generated from the dependencies and files of the milestones: never edit it by hand. An arrow is a dependency, and a green item can run beside another one. A dotted line joins two independent items that never run together, with what they share.

```mermaid
graph LR
  subgraph S1["Step 1"]
    N01["01 Local store"]
  end
  subgraph S2["Step 2"]
    N02["02 Sync protocol"]
    N04["04 Offline indicator"]
  end
  subgraph S3["Step 3"]
    N03["03 Conflict resolution"]
  end
  N01 --> N02
  N02 --> N03
  N01 --> N04
  N02 -.-|"shares dev server, port 5173"| N04
  classDef parallel fill:#d3f9d8,stroke:#2b8a3e,color:#1b1b1b
  class N03,N04 parallel
```

## Parallel Work

**Mode**: `auto`

Milestones 02 and 04 need only 01, so their order is free, but both start the dev server: they run one after the other, never together. The exclusive resources:

- 02, 04: dev server, port 5173

## Decisions

These bind every milestone. Agents never edit them.

- **Last write wins per field**, with a server clock; no CRDT library
- **IndexedDB** through `idb`, no other storage layer
- **Breaking changes are fine**: the database is wiped between milestones, no migrations

## Build Rules

- **Tests stay light**: a task runs `pnpm typecheck` and the Vitest files of the packages it touches. Never run the full e2e suite: the owner runs it
- **Rules stay pure**: `packages/sync` has no I/O and no clock; time comes in as an argument
- **Never claim a criterion you did not check**: a criterion that needs a browser you could not run stays unmet, and is reported
- **Ask rarely**: add an entry to Open Questions only for a choice that changes the design or cannot be undone; apply the safest default and keep going

## Verified Facts

- `idb` 8.0 exposes `openDB` with typed stores (checked 2026-12-01)

## Open Questions

None yet.
