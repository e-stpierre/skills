# Intake

Intake turns the request into the graph of the run, in step 4 of the skill. The same command takes an epic, a prompt, a document, a task list, a GitHub issue or an open pull request: only the graph differs. An epic is read by script, with no planning. Anything else becomes a small graph this session writes to `<run-dir>/graph.draft.json`, checks with `orchestrate.mjs intake --graph`, and records with `--record`.

`request -> what it is -> its size -> graph (or an investigate child sizes it) -> intake --record -> pool -> start`

| Input                                                   | Graph                                                               | Planning                        |
| ------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------- |
| An epic index                                           | One `ship` unit per milestone with a plan, a `gate` per row without | None: the epic is the plan      |
| A request that fits one pull request                    | One `ship` unit                                                     | esp-ship plans it               |
| A request larger than one pull request                  | One `plan` unit, then the epic it merges (Follow-On Run)            | esp-epic, in a child            |
| Open pull requests, or work across several repositories | `adopt`, `await-pr` and `check` units, with `ship` units            | esp-ship plans each `ship` unit |
| Unsure which                                            | One `investigate` unit, then the graph its answer gives             | None until the size is known    |

## Telling the Size

Decide from the request alone: this session reads no source code. Look at what the request asks for, not at how long it is.

**One pull request** when every signal holds:

- One concern: one feature, one fix, one refactor, or one coherent list of small changes that ship and revert together
- One repository, with no pull request that someone else opens or merges on the way
- No technical call that needs a design written and agreed first: the open choices are ones a builder makes, or a few the owner answers in a line
- It fits one esp-ship plan: at most `ship.budgets.orchestrated.max_milestones` (12) milestones, each one reviewable commit

**Larger than one pull request** when any of these holds:

- Several deliverables that each make sense to review, merge or revert alone (a data model, then an API, then a screen)
- An order that must hold across merges: a migration that lands before the code that needs it, a feature flag that ships before its rollout
- A design to settle first: a new subsystem, a choice of storage or protocol, a public interface others will build on
- The request says so: a PRD, a roadmap, "phases", "epic", or a document whose sections each have their own goal and acceptance criteria

**Open pull requests or several repositories** when the request names a pull request URL, a release someone else publishes, or changes in more than one repository that depend on each other.

| Request                                                                                | Size                                          |
| -------------------------------------------------------------------------------------- | --------------------------------------------- |
| "Add a gluten-free filter to the menu page"                                            | One pull request                              |
| A task list of eight small fixes in one app, with no order between them                | One pull request                              |
| `https://github.com/acme/bakery/issues/41`: "Receipts show the wrong tax for takeaway" | One pull request                              |
| "Add online payments: provider account, checkout, refunds, and the admin report"       | Larger: four deliverables, a provider to pick |
| A PRD for loyalty points                                                               | Larger: a PRD is planned as an epic           |
| `https://github.com/acme/bakery/pull/52`                                               | Open pull request                             |
| "Publish the shared price helpers from acme/kitchen-lib, then use them in acme/bakery" | Several repositories                          |
| "Make the site faster"                                                                 | Unsure: an investigation sizes it             |

**When unsure**, do not guess: an `investigate` child sizes the request (see Sizing With an Investigation). Unsure means the request names no concrete change (a goal, a symptom), or the signals above point both ways. A wrong guess costs more than the investigation: a `ship` unit that should have been an epic halts on scope, and an epic for a one-line change wastes a planning session.

## Epic

The request is the path of an epic index (`00_<slug>.md`, with a `## Milestones` checklist). Nothing is planned: the script reads it.

1. Preview, before the run if useful: `orchestrate.mjs intake --epic <index> [--project-dir <checkout>]`. It needs no run and writes nothing
2. Record: `orchestrate.mjs intake --run-dir <run-dir> --epic <index> --record`. `--project-dir` names the checkout when the index is not inside it

Each checklist row with a plan is a `ship` unit, and each row without one is a `gate` that only the owner opens by ticking it. `(needs ...)` gives the dependencies; each plan gives the branch and its `**Files**`; the `## Parallel Work` section gives the mode and the exclusive resources. The state of each unit comes from GitHub and from its fixed run directory, `<runs.root>/<epic-slug>-<NN>`: `merged`, `open-pr`, `resumable` or `not-started` (a gate is `opened` or `closed`). A merged unit is recorded as landed and never starts; an `open-pr` or `resumable` one continues where an earlier session or the ralph loop left it. A ticked row never means merged: `warnings` lists the ticked rows with no merged pull request, for the start message. `--only` (set at `init`) keeps the other milestones from starting.

### An Epic Across Repositories

The `## Repositories` section of an index lists the milestones of other repositories (see [loop-plan.md](../../../../references/loop-plan.md)). Each one gets the checkout of its repository, from `orchestrate.repos`, else a sibling directory whose `origin` matches. `intake` refuses the epic when one is missing, and names the setting to add: tell the owner, and start nothing.

- **`release` units**: added by `intake`, never written in the index. When a milestone needs merged work of another repository whose configuration has `release.branch` and `release.workflow`, a `release` unit goes between the two. `release.mjs` waits for the version pull request that holds that work, merges it once its CI passed, and waits for the release workflow to publish. It has no child and spends no token, and the brief of the next milestone gives the published versions
- **Merge policy**: the strictest of the run's and the one of the unit's repository. With `human`, a release stops at `awaiting-human` once its pull request is ready: the owner merges it, and `pr-merged` starts it again
- **Index ticks**: a milestone of another repository never ticks the index. The next one of the home repository that runs alone ticks the merged rows, and `tick-index` covers those left at the end

### Example: An Epic

The index `docs/tasks/2026-12-21_bakery-storefront/00_bakery-storefront.md` holds:

```markdown
## Milestones

- [x] [01 Menu data](01_menu-data.md)
- [ ] [02 Order form](02_order-form.md) (needs 01)
- [ ] [03 Cart](03_cart.md) (needs 01)
- [ ] 04 Owner review of the order flow (needs 02, 03)
- [ ] [05 Payments](05_payments.md) (needs 04)
```

`intake --epic <index> --record` gives:

`01 (merged) -> 02, 03 -> gate 04 -> 05`

| Unit | Kind   | Depends on | State                                                 |
| ---- | ------ | ---------- | ----------------------------------------------------- |
| 01   | `ship` | none       | `merged`: landed at intake                            |
| 02   | `ship` | 01         | `open-pr`: its child takes the pull request to merge  |
| 03   | `ship` | 01         | `not-started`                                         |
| 04   | `gate` | 02, 03     | `closed`: the owner ticks it after reviewing the flow |
| 05   | `ship` | 04         | `not-started`                                         |

02 and 03 run together only when both plans list their files and the lists do not overlap; `pool` says so in its `reason`.

## One Pull Request

A prompt, a document, a task list or an issue that fits one pull request is one `ship` unit. Its esp-ship run plans it, ships it and merges it; this session writes no plan.

- **A short prompt or an issue**: `brief` holds the request in a few lines (a brief over 10 lines is cut in the child's brief file). For an issue, the brief names its URL, and esp-ship reads it
- **A long prompt, a document or a task list**: `plan_path` names the file, and esp-ship takes it as its request. A long prompt is already in `<run-dir>/request.md` (step 4 of the skill), so `plan_path` names that file
- **`files`**: the files or folders the change touches, when the request names them. A unit with no file list runs beside no other one, which is right for a graph of one unit

### Example: A Prompt

The request: "Add a gluten-free filter to the menu page, with a badge on each gluten-free item." The run is `~/.esp-skills/bakery/runs/2026-12-21-gluten-free-filter`, in a checkout of `acme/bakery`:

```json
{
  "graph_format": 1,
  "units": [
    {
      "id": "gluten-free",
      "kind": "ship",
      "title": "Gluten-free filter on the menu page",
      "repo": "acme/bakery",
      "brief": "Add a gluten-free filter to the menu page, with a badge on each gluten-free item."
    }
  ]
}
```

The graph is `gluten-free`, one unit: one child runs `esp-ship` from the brief, and the run ends when its pull request is merged. With a task list instead, the unit has `"plan_path": "<the path of the list>"` in place of `brief`, and esp-ship imports its items as the plan.

## Larger Than One Pull Request

The request first becomes an epic. One `plan` unit runs `esp-epic` in its own session, without asking anyone: its brief tells it to take each decision at the autonomy level of the run, and to send an important one to the queue as a `question` with its options and the default it applied. Those questions reach this session as `queue` events, and follow the autonomy level like any other (`decide --item <id> --importance <kind>`; see `references/recovery.md` and `references/owner.md`). The `plan` unit merges the epic documents as one pull request.

- **`brief`**: the request, or the path of the document it came from, and the epic folder when the request names one. End it with: "Name the path of the index in the report summary"
- **`repo`**: the repository that holds the epic documents

Once `record --unit <id>` lands the `plan` unit, the epic is read like any other, in a follow-on run (see Follow-On Run): `intake --epic <index> --record`. The launch opened workers for one unit only: once the epic is recorded, `pool` and `child workers` show how many are missing, and the owner is asked for a message to open them.

### Example: A Request That Needs an Epic

The request: "Add online payments to the bakery site: a provider account, checkout, refunds, and a daily report for the admin." Four deliverables and a provider to pick: larger than one pull request.

```json
{
  "graph_format": 1,
  "units": [
    {
      "id": "plan-payments",
      "kind": "plan",
      "title": "Epic for online payments",
      "repo": "acme/bakery",
      "brief": "Plan online payments for the bakery site as an epic: a provider account, checkout, refunds, and a daily report for the admin.\nName the path of the index in the report summary."
    }
  ]
}
```

The first graph is `plan-payments`, one unit. Its child raises AO-1 "Payment provider: a) the provider the shop already invoices with (recommended), b) another one"; at `ask-important` this is a `product` decision, so the owner gets Q1 and the default a is applied at once. The epic documents merge, the report names `docs/tasks/2026-12-21_online-payments/00_online-payments.md`, and the follow-on run records its graph, for example:

`01 provider account -> 02 checkout, 03 admin report -> 04 refunds (needs 02)`

## Open Pull Requests and Several Repositories

These units work as they did before this skill, inside a graph this session writes:

- **`adopt`**: an open pull request taken to merge by a child running `esp-ship --pr`. Needs `repo` and `pr`, the URL of an open pull request of that repository
- **`await-pr`**: a pull request someone else opens (a release bot, a teammate). Needs `repo` and `match` with `head` or `author`, and optional `base` and `title` (a regular expression). It has no child while it looks: `wait start <id>` prints the `wait-for.mjs` command to run in the background, and `wait record <id> --result <file>` keeps the pull request it found. A found pull request is then taken to merge like an `adopt` unit. Only an open pull request matches, so a merged one on a reused head branch is never taken
- **`check`**: a condition to wait for, with no child: `command` exits 0 once it holds (a published package version, a deployment). `cwd` is where it runs, and `settings.timeout_minutes` bounds the wait
- **`release`**: the packages of a library, from its merged units to their publication, in place of an `await-pr` and a `check`. Needs `repo`, `release` with `branch` and `workflow` (as in that repository's configuration), and `depends_on` on every unit it releases
- **`ship`**: the changes of each repository, one unit per pull request, with `depends_on` on what must land first

`settings.checks: "none-expected"` marks a pull request that runs no checks, such as a version bump of a release bot. Each repository is resolved to a checkout by `intake` (`orchestrate.repos`, else the project or a sibling directory whose `origin` matches); a repository listed in `unresolved` gets its `repo_dir` in the graph file before `--record`.

### Example: An Open Pull Request

The request: `https://github.com/acme/bakery/pull/52`.

```json
{
  "graph_format": 1,
  "units": [
    {
      "id": "pr-52",
      "kind": "adopt",
      "repo": "acme/bakery",
      "pr": "https://github.com/acme/bakery/pull/52"
    }
  ]
}
```

The graph is `pr-52`, one unit: one child takes the pull request to merge.

### Example: Several Repositories

The request: "Publish the shared price helpers of acme/kitchen-lib, whose pull request #12 is open, then use them in acme/bakery." The release bot of the library opens a version pull request after each merge, and the release workflow publishes the package.

```json
{
  "graph_format": 1,
  "mode": "sequential",
  "units": [
    {
      "id": "lib-helpers",
      "kind": "adopt",
      "title": "Shared price helpers",
      "repo": "acme/kitchen-lib",
      "pr": "https://github.com/acme/kitchen-lib/pull/12"
    },
    {
      "id": "lib-version",
      "kind": "await-pr",
      "title": "Version packages pull request",
      "repo": "acme/kitchen-lib",
      "depends_on": ["lib-helpers"],
      "match": { "head": "changeset-release/main", "base": "main" },
      "settings": { "checks": "none-expected" }
    },
    {
      "id": "lib-release",
      "kind": "check",
      "title": "Price helpers 1.4.0 published",
      "repo": "acme/kitchen-lib",
      "depends_on": ["lib-version"],
      "command": "npm view @acme/kitchen-lib@1.4.0 version",
      "settings": { "timeout_minutes": 30 }
    },
    {
      "id": "bakery-prices",
      "kind": "ship",
      "title": "Use the shared price helpers",
      "repo": "acme/bakery",
      "depends_on": ["lib-release"],
      "brief": "Replace the local price rounding in src/prices/ with the helpers of @acme/kitchen-lib 1.4.0.",
      "files": ["src/prices/", "package.json"]
    }
  ]
}
```

The graph: `lib-helpers (adopt) -> lib-version (await-pr) -> lib-release (check) -> bakery-prices (ship)`. Two units have a child, two wait with none.

## Sizing With an Investigation

When the size is unclear, the first graph is one `investigate` unit, with no repository needed. Its brief asks for the size, not for a fix:

```json
{
  "graph_format": 1,
  "units": [
    {
      "id": "size",
      "kind": "investigate",
      "title": "Size the request",
      "brief": "Size this request for acme/bakery: 'Make the site faster'. Find what is slow and what the work would be. Answer: one pull request or an epic; the repositories and the open pull requests it involves; the concrete change, in a few lines, as a request a later session can act on."
    }
  ]
}
```

The child answers in `<run-dir>/units/size/result.md` and reports it. Read that file, then write the graph its answer gives (one `ship` unit, one `plan` unit, or the units of open pull requests and other repositories) in a follow-on run, with the concrete change of the answer as the brief. An answer that still leaves the size open goes to the owner as a `scope` question, with the smaller graph as its default.

The graph of this example: `size (investigate)`, then, for an answer like "one pull request: compress the menu photos and lazy-load them", `perf-photos (ship)` in the follow-on run.

## Follow-On Run

A graph is recorded only before any of its units starts, so the work a `plan` or `investigate` unit leads to runs as a new run of this same session. The owner keeps talking to the same session.

1. **End the first run**: once `record --unit <id>` lands the unit and its worker is released, run step 9 of the skill on it with no archive calls and no push: its workers stay open for the next run. Its summary names the next run directory
2. **Bring the epic into the checkout** (`plan` only): the index is read from `<repo-root>`. When that checkout is on its base branch with a clean tree, `git -C <repo-root> pull --ff-only`. Otherwise change nothing in it: ask the owner to update it, and wait
3. **Start the next run**: step 4 of the skill again, with the index or the answer of the investigation as the request, and the same `--autonomy`, `--max-parallel` and `--launcher`. The owner's `--only` range now applies, when the first run recorded one in its notes (`--only <range> for the epic`): pass it to `init` when the new request is the epic index, and drop it with a warning in the start message when the work ends as one pull request. Carry over the answers and defaults that bind the work with `runs.mjs notes --append <text> --run-dir <new-run-dir>`
4. **Take over the workers**: `orchestrate.mjs show --run-dir <first-run-dir>` lists the workers of the first run. Record each one in the new run with `child started <W<n>> --session-id <id> --worktree <path> --model <its model>`
5. **Pool and start**: `pool`, then `child workers`. When `missing` is above 0, a turn the owner did not type cannot open workers: ask the owner for a message, and start what the free workers allow meanwhile. Send a short start message (step 6 of the skill), then go into the loop

## Graph File

`intake --graph <run-dir>/graph.draft.json` checks the file and writes nothing: it prints `{ units, order, unresolved, decisions }`, or exits 1 with every error (a duplicate ID, an unknown kind or dependency, a cycle, a missing field of a kind, a bad setting). Fix each one and run it again, then with `--record`. The fields of a graph this session writes:

- **`graph_format`**: `1`. **`mode`** (optional): `sequential` when the units must run one at a time, else `auto`
- **`id`** (required): letters, digits, dot, underscore or dash, unique. It names the unit run directory `units/<id>/`
- **`kind`** (required): `ship`, `plan`, `investigate`, `adopt`, `await-pr` or `check`. `fix` units are added during the run with `unit add`, and `gate` units come from an epic
- **`repo`**: `owner/name`. Required for `ship`, `plan`, `adopt` and `await-pr`; a `check` without one runs in `cwd`
- **`repo_dir`**: the checkout path, when `intake` cannot resolve it
- **`title`**: one line (defaults to the ID)
- **`depends_on`**: the unit IDs that land first. No cycle, no unknown ID
- **`brief`**: the task in a few lines. Required for `plan` and `investigate`, and for `ship` without `plan_path`
- **`plan_path`** (`ship`): a document or task list esp-ship takes as its request
- **`files`**, **`resources`**: the files a unit changes, and the exclusive resources it uses (a GPU, a fixed port, a shared database). Two units overlap only when both list their files and nothing is shared
- **`settings`**: `merge` (`auto`, `human` or `none`), `review`, `reviewers`, `max_rounds`, `draft`, `branch` (an existing branch to build on), `checks` (`required` or `none-expected`), `timeout_minutes` (a `check` or `await-pr` wait)
- **`pr`** (`adopt`), **`match`** (`await-pr`), **`command`** and **`cwd`** (`check`): as in Open Pull Requests and Several Repositories
