# 02 Sync Protocol

**Branch**: `feature/todo-sync-protocol`

## Required Reading

1. The [plan index](./loop-plan-index.md), its Decisions and Build Rules
2. `packages/store/src/db.ts`: the local store from milestone 01

## Technical Decisions

- The client pushes a batch of field changes and pulls every change after its last cursor, in one request
- The server stamps each change with its clock; the client never trusts its own clock

## Tasks

- [ ] T1 Change log in the local store
- [ ] T2 Sync endpoint
- [ ] T3 Client sync loop

### Task Map

Generated from the dependencies and files of the tasks: never edit it by hand. An arrow is a dependency. Nothing here runs in parallel.

```mermaid
graph LR
  subgraph S1["Step 1"]
    NT1["T1 Change log in the local store"]
  end
  subgraph S2["Step 2"]
    NT2["T2 Sync endpoint"]
  end
  subgraph S3["Step 3"]
    NT3["T3 Client sync loop"]
  end
  NT1 --> NT2
  NT1 --> NT3
  NT2 --> NT3
```

### T1 Change log in the local store

**Goal**: Record every field edit as a change the sync can send.
**Effort**: S
**Files**: packages/store/src/changes.ts, packages/store/src/changes.test.ts

**Requirements**:

- Each edit appends `{ listId, itemId, field, value }` to a `changes` store
- A pushed change is marked sent, never deleted before the server acknowledges it

**Acceptance Criteria**:

- Editing a title offline adds one unsent change

**Validation**:

- `pnpm vitest run packages/store/src/changes.test.ts`

### T2 Sync endpoint

**Goal**: Accept a batch of changes and return the changes after a cursor.
**Effort**: M
**Depends**: T1
**Files**: apps/server/src/sync.ts, apps/server/src/sync.test.ts

**Requirements**:

- `POST /sync` takes `{ cursor, changes }` and returns `{ cursor, changes }`
- The server stamps each change and applies last write wins per field

**Acceptance Criteria**:

- Two clients that push edits to different fields of one item both see both edits

**Validation**:

- `pnpm vitest run apps/server/src/sync.test.ts`

### T3 Client sync loop

**Goal**: Sync on reconnect and every 30 seconds while online.
**Effort**: M
**Depends**: T1, T2
**Files**: apps/web/src/sync-loop.ts, apps/web/src/sync-loop.test.ts

**Requirements**:

- A sync runs on the `online` event and on a 30 second timer, never two at once

**Acceptance Criteria**:

- An edit made offline reaches the server within one sync after reconnecting

**Validation**:

- `pnpm vitest run apps/web/src/sync-loop.test.ts`
