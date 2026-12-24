# Plan Format

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command. A script named `scripts/<name>` (or a bare `<name>.mjs`) is the plugin's script, `../scripts/<name>` from here.

Plan format 1 is the machine-consumable plan that `esp-plan` writes and that `esp-ship` reads. A plan is a markdown file with flat YAML frontmatter and a fixed section and milestone layout, so `scripts/plan.mjs` can parse it into JSON without a model.

```bash
node "../scripts/plan.mjs" parse <run-dir>/plan.md   # plan as JSON
node "../scripts/plan.mjs" lint <run-dir>/plan.md    # plan-lint
node "../scripts/plan.mjs" diff <previous> <next> --run-dir <run-dir>  # amendment check
node "../scripts/plan.mjs" tasks <file>                              # task list as JSON
node "../scripts/plan.mjs" import <file> --run-dir <run-dir>         # task list -> plan.md
node "../scripts/plan.mjs" synthesize --run-dir <run-dir> --title <t> --goal <g> --validation <cmd>
node "../scripts/plan.mjs" batches <run-dir>/plan.md                   # parallel batches
```

## Files and Versions

- Plans live in the run directory only, never in the repository
- `plan.md` is version 1. Each amendment writes the next version as `plan.v<N>.md` (`plan.v2.md`, `plan.v3.md`, ...) and never edits an earlier file
- The frontmatter `version` must match the file name
- Readers always use the latest version: `runs.mjs plan --run-dir <path>` returns its path

## Frontmatter

| Key           | Required | Value                                                    |
| ------------- | -------- | -------------------------------------------------------- |
| `plan_format` | Yes      | `1`                                                      |
| `title`       | Yes      | Short plan title, also the source of the branch name     |
| `type`        | Yes      | `feature`, `bug` or `chore`                              |
| `version`     | Yes      | Plan version, `1` for `plan.md`, `N` for `plan.v<N>.md`  |
| `task`        | No       | The task as the user stated it, in one line              |
| `source`      | No       | Issue URL, document or task list path the task came from |
| `created`     | No       | Date the version was written (`YYYY-MM-DD`)              |

Values are flat scalars (quote strings that contain `:` or `#`). Other keys are invalid, except `x-` extension keys.

## Sections

Top-level sections are `##` headings, in this order:

1. `## Overview` (required): what the task achieves and why, in a few sentences
2. Context sections (optional, any title): type-specific material such as `## Requirements`, `## Architecture`, `## Root Cause`, `## Current State`. They come after Overview and before Milestones. `esp-plan` adds `## Parallel Batches` last, from `plan.mjs batches` (see Parallel Batches)
3. `## Milestones` (required): one `###` block per milestone (see below)
4. `## Risks` (required): a list, or `- None`
5. `## Open Questions` (required): a list, or `- None`. An autonomous build proceeds without answers, so keep only questions the plan could not settle and state the assumption the plan makes
6. `## Out of Scope` (required): a list, or `- None`

HTML comments are ignored. Lists use `-`, `*` or `1.`, and indented lines continue the previous item.

## Milestones

Each milestone is one coherent, reviewable commit. `esp-ship` implements one milestone per builder run and produces exactly one commit for it.

```markdown
### M2: Add token refresh

- **Goal**: Expired access tokens are refreshed without logging the user out
- **Complexity**: medium
- **Depends**: M1
- **Files**: `src/auth/refresh.ts`, `src/auth/session.ts`, `tests/auth/refresh.test.ts`

#### Tasks

1. Add `refreshToken()` that calls the provider token endpoint
2. Retry the failed request once after a refresh

#### Acceptance Criteria

- A request with an expired token succeeds after one refresh
- A failed refresh logs the user out

#### Validation

- `pnpm test tests/auth`
```

| Element                    | Rule                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Heading                    | `### M<n>: <title>`. IDs are `M1`, `M2`, ... and unique. An amendment never reuses a removed ID                      |
| `**Goal**`                 | One sentence, the outcome of the milestone                                                                           |
| `**Complexity**`           | `trivial`, `low`, `medium` or `high`. It selects the builder model from config. Plans never name models              |
| `**Depends**`              | `none`, or a comma-separated list of earlier milestone IDs. Milestones are listed in dependency order                |
| `**Files**`                | Comma-separated paths the milestone creates or changes, in backticks                                                 |
| `#### Tasks`               | Ordered, actionable steps                                                                                            |
| `#### Acceptance Criteria` | Objective checks the verifier can confirm                                                                            |
| `#### Validation`          | Commands that prove the milestone, each item starting with the command in backticks, then `(heavy)` for a heavy test |

**Heavy tests** (full end-to-end suites, browser playtests, long simulations, database suites): list one only when the milestone works on it, or changes something important that only it covers, and mark it: ``- `pnpm e2e checkout` (heavy)``. `plan.mjs parse` lists them in `heavy` too. With `ship.gates_scope: ci`, they are the only commands a builder runs, and a heavy test the plan does not name is skipped by design.

No other `**Field**` or `####` subsection is allowed in a milestone. Plan-lint warns on milestones with more than 12 tasks or 20 files, and, with `--max-milestones <n>` (`esp-plan` passes `ship.budgets.orchestrated.max_milestones`), on a plan with more than `n` milestones, completed ones included.

## Parallel Batches

`esp-ship` builds milestones of the same batch at the same time, each on its own branch and worktree. `plan.mjs batches <file>` prints the batches:

- **Waves**: wave N holds the milestones whose longest `Depends` chain has N - 1 links, so every milestone of a wave can start once the earlier waves are done
- **Batches**: each wave is split, in plan order, into batches of milestones whose `Files` do not overlap. Two refs overlap when they are the same path, one is a directory of the other, or a glob's directory prefix covers the other. A milestone with `.` (or a top-level glob) covers the whole repository and is always a batch alone
- **Options**: `--max-parallel <n>` caps a batch (`esp-ship` passes `ship.max_parallel`), and `--completed <M1,M2>` or `--run-dir <path>` (its `state.json`) leaves completed milestones out
- **Output**: `{ waves: [{ wave, milestones, batches }], max_batch, parallel, summary }`. `parallel` is true when a batch holds two or more milestones. `summary` has one line per wave, such as `Wave 2: M2 + M3, then M4`

Plan-lint warns on two milestones with no dependency path between them that share a file (they can only run one after the other), and, in a plan of two or more milestones, on a milestone whose files cover the whole repository.

## Parsed JSON

`plan.mjs parse` prints:

```json
{
  "plan_format": 1,
  "title": "Add OAuth login",
  "type": "feature",
  "version": 1,
  "task": "Add Google OAuth login",
  "source": null,
  "created": "2026-11-08",
  "overview": "...",
  "context": [{ "title": "Architecture", "body": "..." }],
  "milestones": [
    {
      "id": "M1",
      "title": "Add the OAuth provider",
      "goal": "...",
      "complexity": "medium",
      "depends": [],
      "files": ["src/auth/provider.ts"],
      "tasks": ["..."],
      "acceptance": ["..."],
      "validation": ["pnpm test tests/auth"]
    }
  ],
  "risks": ["..."],
  "open_questions": [],
  "out_of_scope": ["..."]
}
```

`- None` becomes an empty list. Exit codes: `0` valid, `1` invalid plan (errors printed), `2` usage error.

## Milestone Size

One builder implements a milestone in one context. Size a milestone by what its builder must read, write and try, not by its number of tasks: aim for a builder that ends between 250k and 300k tokens of context. One automatic compaction is acceptable. Split a milestone expected to compact more than once: a very large task that compacts again and again is the one thing to prevent. Smaller is fine when the work is small: never merge milestones only to reach the target, and never cut one that fits it.

- **Layers**: split a change that crosses the domain rules, the protocol, the server and the client. The rules and their content come first, with their tests, and the wiring second. For a discount code: the pricing rule and the codes in one milestone, the endpoint and the checkout form in the next
- **Searches**: work whose result is found by trying (a layout, a look, a threshold, a performance target) is its own milestone, for one item or one set of items. Each try stays in the builder's context, so a search inside another milestone is what makes it grow
- **Limit of a search**: its tasks state the most tries and the fallback, for example "after 10 failed variants, take the simplest one that passes and log it"
- **Scores**: an acceptance criterion is something the builder can check itself (a test, a measure, a command). A score given by a fresh reviewer is a step of the session that orchestrates the work, never a criterion of the builder, which would loop on an opinion it cannot produce

## Amendments

An amendment changes only the remaining milestones:

1. Read the latest version (`runs.mjs plan`) and the completed milestones: the `milestones` entries of `<run-dir>/state.json` with `status: done` (written by `esp-ship`), plus any IDs the caller passes
2. Write `plan.v<N+1>.md` with `version: N+1`. Copy every completed milestone block unchanged. Change, add or remove only remaining milestones, and give new milestones new IDs
3. Run `plan.mjs diff <previous> <next> --run-dir <run-dir>`. It fails when a completed milestone changed or disappeared, when the version is not the next one, or when the new plan does not lint. Its `affects` list holds the changed, added and removed IDs
4. Log it as one decision with `runs.mjs decision --run-dir <run-dir>`: `phase: plan`, `source: operator` when the user asked for it (`agent` otherwise), `risk: medium` (`high` when it changes scope or a public API), `decision: "Plan amended as version <N+1>"`, the amendment text as `rationale`, and `refs` with `plan.v<N+1>.md` and the `affects` IDs

## Plans Without a Planning Model

Two commands write `plan.md` with no model and no codebase exploration. Both write `--out <file>`, else `<run-dir>/plan.md`, else print the plan. They refuse to overwrite an existing file, and print the lint report of the written file.

- **`import <file>`**: converts a task list into a plan draft. A task list has a checkbox progress list whose items start with a package ID (`- [ ] FRC-02: Health probe`, `- [x] ORC-001 Scheduler loop`, `- [ ] T3 Add the tiers`: a prefix, a hyphen and a number, or one capital letter and a number) and one heading per package at any level (`#### FRC-02: Health probe`). Each unchecked package becomes one milestone, in dependency order, titled `<package ID> <title>`. The package's `**Goal**`, `**Complexity**` (or `**Effort**`; `trivial`, `low`, `medium`, `high` or a size `XS`, `S`, `M`, `L`; `XS` is `trivial`; default `medium`), `**Depends**` (package IDs, mapped to milestone IDs; dependencies on checked packages are dropped) and `**Files**` fields, and its Tasks (or Requirements), Acceptance Criteria and Validation lists (as subsections or bold labels), become the milestone's. Checked packages go to `## Out of Scope`, a `## Source Document` context section names the source and says its sections outside the packages apply to every milestone, a `## Packages` context section maps milestone IDs to package IDs, and `source` holds the path. A field the source lacks stays empty, so the lint errors name what is left to fill. `tasks <file>` prints the parsed task list
- **`synthesize`**: a one-milestone plan from `--title`, `--goal` and at least one `--validation <command>` (repeat it for more), with optional `--files <a,b>` (default `.`, the whole repository), `--task`, `--acceptance`, `--complexity` and `--type`

## Plan-Lint

`plan.mjs lint` checks the frontmatter, the section names and order, every milestone field and subsection, unique IDs, dependencies on earlier milestones only, complexity values, and validation commands. It returns `{ file, valid, version, milestones, errors, warnings }`. Warnings (open questions, large milestones, milestones that cannot run in parallel) do not fail the lint.

## Example

```markdown
---
plan_format: 1
title: Add OAuth login
type: feature
version: 1
task: Add Google OAuth login to the web app
created: 2026-11-08
---

# Plan: Add OAuth login

## Overview

Users can sign in with Google. Sessions use the existing session store, so the rest of the app is unchanged.

## Architecture

- A provider module wraps the OAuth flow, following the pattern of `src/auth/password.ts`
- The callback route creates a session through `createSession()`

## Milestones

### M1: Add the OAuth provider

- **Goal**: The app can complete a Google OAuth flow and read the user profile
- **Complexity**: medium
- **Depends**: none
- **Files**: `src/auth/google.ts`, `tests/auth/google.test.ts`

#### Tasks

1. Add `src/auth/google.ts` with `authorizeUrl()` and `exchangeCode()`
2. Add unit tests with a mocked token endpoint

#### Acceptance Criteria

- `exchangeCode()` returns the profile for a valid code
- An invalid code raises `AuthError`

#### Validation

- `pnpm test tests/auth`

### M2: Add the login route

- **Goal**: Users sign in with Google from the login page
- **Complexity**: low
- **Depends**: M1
- **Files**: `src/routes/login.ts`, `src/views/login.html`

#### Tasks

1. Add `/auth/google` and `/auth/google/callback`
2. Add the "Sign in with Google" button

#### Acceptance Criteria

- A successful callback creates a session and redirects to `/`

#### Validation

- `pnpm test`
- `pnpm lint`

## Risks

- The provider rate-limits token exchanges during tests: the tests mock the endpoint

## Open Questions

- None

## Out of Scope

- Other OAuth providers
```
