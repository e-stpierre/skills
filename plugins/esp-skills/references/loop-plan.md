# Loop Plan

A ralph loop runs many fresh agents, one per iteration, and each one knows only the prompt, the files and the run notes. The plan it works from must answer what a new agent would otherwise guess: which unit is next, what done means, which rules bind every unit, and what was already decided. This file is the structure esp-epic writes and esp-ralph checks before it builds a prompt, and how a plan that falls short is adapted. An epic (one pull request per milestone, shipped by esp-ship) is shipped by esp-orchestrate first, with agentic-forge's ralph loop as the fallback: the child sessions of the one and the iterations of the other can spawn esp-ship's subagents. esp-ralph runs the other loop plans, whose units one agent does alone.

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command.

## Structure

The terms: an **epic** is the index with its milestone documents; a **milestone** is one unit (in an epic, one pull request shipped by one esp-ship run); a **task** is one `T<n>` package of a milestone, built as one commit.

A loop plan is an index, with its milestones either in the index or in one sub-plan document each. Sub-plans are optional: a short phase keeps every milestone in the index.

### Index

- **Goal**: one paragraph on what the work delivers and the end state that closes it
- **How the plan is organized**: what one milestone is (one unit, and in an epic one pull request), the ID scheme (`M<n>`, `T<n>`), and where IDs may appear (plans, commits, pull requests; never code)
- **Working a milestone**: the numbered steps every iteration follows, from the branch to the merge, naming the delivery skill (esp-ship in an epic), the full gates and the review round
- **Branches and pull requests** (when units are pull requests): one branch per milestone, the order rule (a milestone starts once every milestone it needs is merged; the previous one merged first only in a `sequential` index), and what never happens (a merge with a failing check)
- **Milestones**: the tracker, a checklist in order with the dependencies of each item, linking each sub-plan. An epic adds `### Milestone Map` after it (see Maps)
- **Parallel Work** (optional): what is true of the work for the orchestrator (see below). Without it, milestones run in order only when the index says so
- **Repositories** (optional): the milestones that change another repository (see below). Without it, every milestone belongs to the repository of the index
- **Decisions**: the choices that bind every milestone, which agents never edit. In an epic with a design (see [requirement-docs.md](requirement-docs.md)), each one cites the `D<n>` or `P<n>` decision it comes from, and the design holds its rationale
- **Build rules**: test scope (what a task runs, what it never runs), purity or layering rules, the evidence bar for a criterion, and the bar for asking the user
- **Verified facts** (optional): library versions and APIs checked, with the date
- **Open questions**: where a blocked agent writes a question for the user: a section of the index, or a link to the epic's questions document

See [loop-plan-index.md](examples/loop-plan-index.md).

#### Parallel Work

The optional `## Parallel Work` section holds what is true of the work, never how a run behaves (the number of children and the autonomy stay in the configuration):

- A `**Mode**` line: `auto` or `sequential`
- One list item per group of milestones, naming the exclusive resources of those milestones: `- 03: gpu` or `- 05, 06: shared database, port 5173`

Without the section, the mode is `auto`, or `sequential` when the index states a strict order elsewhere (for example "no milestone starts before the previous one is merged"). An index that wants parallel work says so with `**Mode**: auto` and states no such strict order.

Parallel work is allowed, never a goal. Two milestones overlap only when neither depends on the other, their `**Files**` lists are present and disjoint, they share no exclusive resource, and the mode is not `sequential`. A plan never invents independence to gain parallelism, and a sequential epic is as valid as a parallel one.

The tasks of one milestone follow the same rule, from their `**Depends**` and `**Files**`: esp-ship builds the independent ones at the same time, each on its own branch, and merges each into the milestone branch.

#### Maps

An epic shows its dependencies and what can run in parallel as two Mermaid graphs, both generated:

```bash
node "../scripts/orchestrate.mjs" map --epic <index> --project-dir <repo-root> --write   # ### Milestone Map, in the index
node "../scripts/plan.mjs" map <milestone file> --write                                  # ### Task Map, in one milestone document
```

- Each one goes after its checklist. `--write` replaces the map that is there, and `--verify` exits 1 when it is missing or no longer matches
- Never edit a map by hand: change `(needs ...)`, `**Depends**`, `**Files**` or the exclusive resources, then write it again
- A step holds what can start once the steps before it are done. A dotted line joins two independent items that never run together, with what they share. How many run at once is a setting (`orchestrate.max_parallel`, `ship.max_parallel`), not a property of the map

#### Repositories

An epic can ship milestones in several repositories. The index and every plan stay in one of them, the home repository, and the optional `## Repositories` section lists the milestones of the other ones:

```markdown
## Repositories

- `acme/kitchen-lib`: 01, 02
```

- One list item per other repository, as `<owner>/<name>`, with its milestones. A milestone it does not list belongs to the home repository
- The branch, the `**Files**` and the commands of a plan are those of its own repository. Two repositories share no file, so their milestones can overlap, unless they share an exclusive resource
- A repository that publishes packages through a version pull request says so in its own `.esp-skills/config.json` (`release.branch`, `release.workflow`). The orchestrator then releases the merged milestones before a milestone of another repository that needs them: the index holds no release step
- Each library milestone includes its changeset, and stays compatible with the version in use: the home repository keeps working until its own milestone uses the new one

Only esp-orchestrate runs such an epic: a ralph loop works in one repository.

### Milestone

One section of the index, or one sub-plan document, with:

- **Header**: the branch, in an epic
- **Required reading**: what to read before changing code, in order
- **Technical decisions**: the choices of this milestone only
- **Tasks**: a checklist of `T<n>` packages, with its `### Task Map` in an epic (see Maps), then one heading per package with `**Goal**`, `**Effort**` (`S`, `M`, `L`), `**Depends**`, `**Files**`, `**Requirements**`, `**Acceptance Criteria**` and `**Validation**` (a list of commands). esp-ship imports this list as its milestones, one verified commit per task

See [loop-plan-milestone.md](examples/loop-plan-milestone.md).

## Checks

Run each check on the source and every sub-plan it links. Each one passes, or names the gap:

1. **Units**: every unit has an ID, a place in the order and its dependencies. A milestone plan names the `**Files**` of each task, since a missing list keeps a milestone from overlapping. A unit sized for one iteration: at most about eight tasks, in one area of the code. A larger one is a split candidate
2. **Tracker**: the document says how a unit is marked done and in progress, and an iteration can update it (a checklist, or a status line per unit)
3. **Tasks** (an epic): `node "../scripts/plan.mjs" import <milestone file> --run-dir <tmp>` prints `valid: true` for every milestone document not done, so esp-ship can import it without a planning model. Each error it prints is a gap
4. **Acceptance**: every task has at least one checkable criterion and a validation command scoped to its tests
5. **Rules for agents**: the index has Decisions and Build rules, with the test scope and the bar for asking. Without them, every iteration decides alone and differently
6. **Required reading**: each milestone names what to read first
7. **Maps** (an epic): both map commands exit 0 with `--verify`, on the index and on every milestone document not done
8. **Open questions**: a question the plan leaves open, that a unit depends on, is asked of the user before the loop starts, not left to an iteration

## Adapting

Adapt the plan to the structure with the smallest change that closes each gap, written in the plan's own style and language:

- **Add** what is missing: a section of the index, a tracker checklist, a missing field of a task (an acceptance criterion from the task's requirements, a validation command from the repository's test scripts, an effort from the task's size)
- **Split** a unit that is too large into consecutive units, each with its own tasks and the same dependencies
- **Never** change a decision, a requirement or an acceptance criterion the plan already states, and never mark a unit done. A gap that needs one of those is a question for the user
- **New documents**: a sub-plan document is created only when the user asks for one, or when a milestone of the index holds more than about twenty lines of tasks

Show the gaps and the proposed changes as a short list before writing them.
