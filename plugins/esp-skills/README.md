# ESP Skills

## Overview

A single plugin bundling every skill in this repository: standardized git workflows, GitHub PR maintenance, high-signal code review, interactive SDLC planning and analysis, lightweight helpers, markdown style enforcement, skill authoring, and the orchestration of changes that span several pull requests or repositories. Skills are human-in-the-loop by default: they infer what they can from context and ask clarifying questions only when needed. Skills marked **Beta** are usable but may change.

Every skill is invoked as `/esp-skills:<skill>` in Claude Code and as `$<skill>` in Codex (see [Install](#install)). In Claude Code, unqualified names (`/esp-commit`, `/esp-qna`) also work as long as no other installed plugin provides a skill with the same name.

Arguments work like a standard CLI: discrete values are named options with a short and a long name (`-t|--type <type>`), and only trailing free text is positional (see [Complete Examples](#complete-examples)).

- `/esp-skills:esp-branch --slug add-oauth --issue 123` - Create a branch with standardized naming
- `/esp-skills:esp-commit` - Commit changes with a structured message
- `/esp-skills:esp-pr` - Create a pull request with a contextual description
- `/esp-skills:esp-fix-review --wait --reviewers codex --pr 42` - Wait in the background until Codex has reviewed the head commit of PR 42 and its CI checks have finished, then fix, reply to, or defer the comments and the failing checks
- `/esp-skills:esp-fix-review --internal --run-dir <run>` - Apply the findings of the last `esp-review` of a run, without a PR
- `/esp-skills:esp-merge --pr 42` - Merge PR 42 once its checks, threads, reviews and branch protection allow it, with the method the repo allows
- `/esp-skills:esp-review --target "PR 123"` - Review a pull request across correctness, security, tests and conventions, with classified findings
- `/esp-skills:esp-prd Let users save a search and get notified of new results` - Define a product requirement (a bug, a story, an epic or a product) as a PRD, with question rounds in plain language, its decisions and a questions document
- `/esp-skills:esp-epic docs/tasks/2026-12-08_saved-searches/prd-saved-searches.md` - Design and plan a multi-PR epic from a PRD: the technical design, one plan per pull request, and an index that `esp-orchestrate` reads first, with a ralph loop prompt as the fallback
- `/esp-skills:esp-plan --type feature Add OAuth login` - Plan a feature as parseable milestones in a run directory
- `/esp-skills:esp-ship Fix the off-by-one in the pager` - Ship a small prompt to a merged PR in one session (the inline track), moving to milestones when it is not small
- `/esp-skills:esp-ship https://github.com/o/r/issues/31` - Ship an issue: triage picks the inline track or a generated plan from its size
- `/esp-skills:esp-ship ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md` - Ship a plan: one verified commit per milestone, internal review, bot review and CI fixes, merge
- `/esp-skills:esp-ship docs/backlog.md` - Ship the unchecked packages of a task list (checkbox list plus one heading per package), imported as a plan and built in parallel batches where their files do not overlap
- `/esp-skills:esp-orchestrate docs/epics/bakery/index.md` - Take an epic or a change that spans several PRs or repositories to merged code: one child session per unit, steered from Desktop or the phone, with local cleanup after each merge
- `/esp-skills:esp-ralph docs/tasks/improvements.md` - Work through a task list (an improvement backlog, a findings document) as a ralph loop: one fresh agent and one task per iteration, run as a background workflow and steered by a message in the same session
- `/esp-skills:esp-codex Explain why the export test is flaky` - Delegate a task to Codex in a read-only sandbox and report its answer; `--review` runs a Codex review instead
- `/esp-skills:esp-recap --last 7d` - Recap the runs of the last week; `--risks` lists high-risk decisions and critical findings, and a question gets an answer with sources
- `/esp-skills:esp-retro --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login` - Retro of a run: context of every session and subagent against a 300k/400k budget, tokens, durations, kills, errors and improvement tasks
- `/esp-skills:esp-analyze --type security` - Analyze the codebase for security issues
- `/esp-skills:esp-qna How does OAuth 2.0 work?` - Get a concise answer without code changes
- `/esp-skills:esp-config set --key pr.draft true` - Change a configuration default

### Choosing a Skill

- **`esp-ship`**: one pull request, or one milestone of a plan: a prompt, an issue, a plan or a task list, built, reviewed and merged in one session
- **`esp-orchestrate`**: an epic, a larger request or several pull requests (possibly in several repositories): one child session per unit, started from a Claude Code session on Desktop or the phone. Claude Code only. Set it up with the [orchestrator setup guide](../../docs/orchestrator-setup.md)
- **`esp-epic`**: design and plan work that spans several pull requests. It writes an epic ready for `esp-orchestrate` first, and a ralph loop prompt as the fallback runner
- **`esp-ralph`**: a task list (an improvement backlog, a findings document), one task per iteration, run as a background workflow. Not a runner for an epic

### Install

<!-- esp-install:start -->

**Claude Code**: add the marketplace and install the plugin from a session:

```bash
/plugin marketplace add e-stpierre/skills
/plugin install esp-skills@esp
```

To pick up a new version, refresh the marketplace, then update the plugin:

```bash
/plugin marketplace update esp
/plugin update esp-skills@esp
```

**Codex**: add the marketplace and install the plugin from a terminal, then check that it is installed:

```bash
codex plugin marketplace add e-stpierre/skills
codex plugin add esp-skills@esp
codex plugin list --marketplace esp --json
```

To pick up a new version, refresh the marketplace snapshot, then add the plugin again:

```bash
codex plugin marketplace upgrade esp
codex plugin add esp-skills@esp
```

**Pick one install route per harness**: install esp-skills in each harness from this marketplace only. A second route (a copy of the skills, another skill installer) loads duplicate skills that shadow each other and update separately.

**Pin a release**: add the marketplace at a release tag to stay on that version (replace `v0.12.5` with any release tag):

```bash
# Claude Code
/plugin marketplace add e-stpierre/skills#v0.12.5

# Codex: either form
codex plugin marketplace add e-stpierre/skills@v0.12.5
codex plugin marketplace add e-stpierre/skills --ref v0.12.5
```

**Invoke a skill**:

| Harness     | Syntax                                                                                         | Example                  |
| ----------- | ---------------------------------------------------------------------------------------------- | ------------------------ |
| Claude Code | `/esp-skills:<skill>`, or `/<skill>` when no other installed plugin has a skill with that name | `/esp-skills:esp-commit` |
| Codex       | `$<skill>`, or pick it from `/skills`                                                          | `$esp-commit`            |

**Verified**: Codex remote install on 2026-11-26; version resolution from `plugin.json` with Claude Code 2.1.332 and Codex CLI 0.167.0 on 2026-11-28.

<!-- esp-install:end -->

### Recommended Settings

**Set `autoCompactWindow` to `400000`** in `~/.claude/settings.json` (Claude Code). It is highly recommended: the skills size a milestone for a builder of 250k to 300k tokens, set no limit on the main session, and leave a longer context to automatic compaction. A smaller window compacts ordinary milestones.

```json
{ "autoCompactWindow": 400000 }
```

### Harness Support

How each skill group runs in each harness: `Full`, `Degraded` (runs with a limit, named in parentheses) or `Unsupported`.

| Skills                                                                      | Claude Code | Codex                                  | Claude cloud               | claude.ai chat      |
| --------------------------------------------------------------------------- | ----------- | -------------------------------------- | -------------------------- | ------------------- |
| esp-branch, esp-commit, esp-pr, esp-markdown, esp-qna, esp-rubberduck       | Full        | Full                                   | Full                       | Degraded (no shell) |
| esp-config, esp-analyze, esp-create-skill, esp-plan, esp-recap, esp-cleanup | Full        | Full                                   | Full                       | Unsupported         |
| esp-retro                                                                   | Full        | Degraded (run directories only)        | Full                       | Unsupported         |
| esp-review, esp-fix-review, esp-merge                                       | Full        | Full (inline review without subagents) | Degraded (GraphQL)         | Unsupported         |
| esp-ship                                                                    | Full        | Degraded (sequential)                  | Degraded (GraphQL, waits)  | Unsupported         |
| esp-orchestrate                                                             | Full        | Unsupported (refused)                  | Unsupported (no children)  | Unsupported         |
| esp-ralph                                                                   | Full        | Unsupported (refused)                  | Full                       | Unsupported         |
| esp-codex                                                                   | Full        | Unsupported (refused inside Codex)     | Unsupported (no Codex CLI) | Unsupported         |

Codex shipping stays `Degraded` until the pause-and-resume check of a later release. The Claude cloud cells come from research, not from a run: `gh` calls backed by GraphQL (PR threads, merge readiness) are expected to fail there.

## Documentation

- **[Orchestrator Setup](../../docs/orchestrator-setup.md)** - Prepare a PC and a phone for `esp-orchestrate`: the Desktop and phone settings, keeping the PC awake, a first run, versioning the run files and the fallback loop
- **[Cost and Tokens](../../docs/cost-and-tokens.md)** - Where the tokens of a long run go, and the patterns that keep them low

## Agents

Subagents spawned by the workflow skills. Each ends with a short markdown reply (`Status:`, `Commit:`, `Summary:` and, when needed, `Blockers:`, `Discovered:` and `Question:` lines; see Replies in `references/decision-policy.md`) and keeps details in the run dir. Spawn sites pass the model and effort of the role from the config (see `references/model-selection.md`); the frontmatter model is only a fallback.

| Agent                     | Description                                                                         |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `esp-skills:esp-builder`  | Implements one milestone or one set of review fixes as exactly one commit           |
| `esp-skills:esp-codex`    | Relays one task or review to Codex with `codex.mjs` and returns Codex's result      |
| `esp-skills:esp-iterator` | Runs one ralph loop iteration: one unit of a task, one commit, a structured status  |
| `esp-skills:esp-reviewer` | Read-only, fresh-context review with a find and verify pass and classified findings |
| `esp-skills:esp-verifier` | Re-runs gates and checks acceptance criteria without changing code                  |

## Skills

### Git

| Skill                    | Description                                          |
| ------------------------ | ---------------------------------------------------- |
| `/esp-skills:esp-branch` | Create branches with standardized naming conventions |
| `/esp-skills:esp-commit` | Commit changes with structured messages              |
| `/esp-skills:esp-pr`     | Create pull requests with contextual descriptions    |

### Config

| Skill                    | Description                         |
| ------------------------ | ----------------------------------- |
| `/esp-skills:esp-config` | Manage the esp-skills configuration |

### GitHub

| Skill                        | Description                                                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/esp-skills:esp-fix-review` | Fix, reply to, or defer the PR comments and failing checks in one round and push (more rounds with `--max-rounds`), or apply `esp-review` findings |
| `/esp-skills:esp-merge`      | Merge a PR under objective conditions, with the method the repository allows, rebasing when behind                                                 |

### Code Review

| Skill                    | Description                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `/esp-skills:esp-review` | Review a diff, branch or PR across dimensions; findings classified A, B-Decide, B-Scope |

### SDLC

| Skill                         | Description                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `/esp-skills:esp-prd`         | **Beta** - Define or refine a product requirement as a PRD, with its open questions       |
| `/esp-skills:esp-plan`        | **Beta** - Create or amend a machine-readable implementation plan                         |
| `/esp-skills:esp-ship`        | **Beta** - Any task to merged PR: inline, or as verified milestones                       |
| `/esp-skills:esp-orchestrate` | **Beta** - An epic or a multi-PR change to merged code, through child sessions            |
| `/esp-skills:esp-epic`        | **Beta** - Design and plan a multi-PR epic: design, one plan per PR, ready to orchestrate |
| `/esp-skills:esp-ralph`       | **Beta** - Run a task list as a ralph loop workflow, one task per iteration               |
| `/esp-skills:esp-recap`       | **Beta** - Recap runs, report their risks, or answer with sources                         |
| `/esp-skills:esp-retro`       | **Beta** - Retro of runs and sessions: context budget, tokens, durations, errors          |
| `/esp-skills:esp-cleanup`     | **Beta** - Delete the old files of finished runs, by hand or as a scheduled job           |
| `/esp-skills:esp-analyze`     | **Beta** - Analyze codebase for bugs, debt, docs, security, or style                      |

### Runtime

| Skill                   | Description                                                                |
| ----------------------- | -------------------------------------------------------------------------- |
| `/esp-skills:esp-codex` | **Beta** - Run a task or a read-only review on Codex and report its answer |

### Workflows

Saved Workflow scripts in `workflows/`, run with the Workflow tool and listed as `esp-skills:<name>`. A skill launches them; you rarely call one directly.

| Workflow                    | Description                                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `esp-skills:esp-ralph-loop` | One fresh `esp-iterator` agent per iteration until the task is complete, blocked or out of iterations |

### Helpers

| Skill                        | Description                                         |
| ---------------------------- | --------------------------------------------------- |
| `/esp-skills:esp-qna`        | Answer user questions with clear, concise responses |
| `/esp-skills:esp-rubberduck` | Rubber duck debugging and idea clarification        |

### Style

| Skill                      | Description                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `/esp-skills:esp-markdown` | **Beta** - Enforce markdown formatting conventions and non-auto-fixable lint rules |

### Skill Building

| Skill                          | Description                                                        |
| ------------------------------ | ------------------------------------------------------------------ |
| `/esp-skills:esp-create-skill` | **Beta** - Create a new Claude Code skill following best practices |

## Hooks

| Hook                                | Event         | Purpose                                                                                                                                           |
| ----------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [builder-context](hooks/hooks.json) | `PostToolUse` | With `ship.builder.limit_tokens` set, tells an `esp-builder` past it to hand its milestone over. Runs only after a builder records a task as done |

## Configuration

Configuration is optional. Every skill works with the built-in defaults, and `/esp-skills:esp-config` creates and edits config files. Skills resolve their settings through `scripts/config.mjs`, which merges these layers (later wins):

1. Built-in defaults: `references/config-defaults.json`
2. User config: `~/.esp-skills/config.json` (`ESP_SKILLS_HOME` overrides `~/.esp-skills`)
3. Project config: `<repo>/.esp-skills/config.json`
4. Skill arguments

esp-ship freezes the merged config in its run directory on the first call (`config.snapshot.json`), so a resumed run keeps the config it started with. The phase skills it runs pass `--run-dir` to `config.mjs`, which then reads that snapshot in place of the user and project layers (`node scripts/config.mjs get merge --run-dir <run>`).

Objects merge key by key; arrays and scalars replace. Invalid config fails with the file, key path and expected type. Files are validated against `references/config.schema.json`; add its URL as `$schema` for editor completion:

```json
{
  "$schema": "https://raw.githubusercontent.com/e-stpierre/skills/main/plugins/esp-skills/references/config.schema.json",
  "version": 1,
  "pr": { "draft": true },
  "commit": { "style": "conventional" }
}
```

Keys read by the current skills:

| Key                                          | Default                                                    | Read by                                   | Effect                                                                                                                                                   |
| -------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaults.language`                          | `en-US`                                                    | `esp-commit`, `esp-pr`                    | Language of generated messages                                                                                                                           |
| `branch.pattern`                             | `{category}/{issue}_{name}`                                | `esp-branch`                              | Branch name when an issue ID is known                                                                                                                    |
| `branch.pattern_without_issue`               | `{category}/{name}`                                        | `esp-branch`                              | Branch name when no issue ID is known                                                                                                                    |
| `branch.default_category`                    | `feature`                                                  | `esp-branch`                              | Category when none is given or inferred                                                                                                                  |
| `branch.categories`                          | `feature, fix, chore, doc, refactor, poc`                  | `esp-branch`                              | Suggested categories (others still work)                                                                                                                 |
| `commit.style`                               | `plain`                                                    | `esp-commit`, `esp-pr`, `esp-fix-review`  | `plain` imperative title or `conventional` commits, for commits and PR titles                                                                            |
| `commit.co_author`                           | `true`                                                     | `esp-commit`                              | Add the `Co-Authored-By` trailer                                                                                                                         |
| `commit.plan_step_prefix`                    | `true`                                                     | `esp-commit`                              | Prefix titles with `[Task N]` when following a plan                                                                                                      |
| `pr.base`                                    | `null`                                                     | `esp-pr`                                  | Base branch, `null` uses the repository default branch                                                                                                   |
| `pr.draft`                                   | `false`                                                    | `esp-pr`, `esp-ship`                      | Open PRs as drafts (esp-ship then stops before the merge)                                                                                                |
| `pr.attribution`                             | `true`                                                     | `esp-pr`                                  | Append the AI attribution line                                                                                                                           |
| `analyze.output_dir`                         | `analysis`                                                 | `esp-analyze`                             | Directory for analysis reports                                                                                                                           |
| `plan.default_type`                          | `auto`                                                     | `esp-plan`                                | Plan type when `--type` is not given                                                                                                                     |
| `plan.explore_agents`                        | `feature: 3, bug: 2, chore: 2`                             | `esp-plan`                                | Explore subagents per plan type                                                                                                                          |
| `defaults.interactive`                       | `off`                                                      | `esp-plan`, `esp-review`, `esp-ship`      | When skills stop to ask (`off`, `plan`, `all`)                                                                                                           |
| `defaults.models`                            | see `references/model-selection.md`                        | `esp-plan`, `esp-review`, `esp-ship`      | Model and effort per subagent role                                                                                                                       |
| `worktrees.root`                             | `~/.esp-skills/{repo}/worktrees`                           | `esp-ship`                                | Where the worktrees of runs and of parallel milestones are created; `{repo}` is the repository name                                                      |
| `worktrees.setup.link`                       | `[]`                                                       | `esp-ship`                                | Paths of the main checkout (git-ignored) linked into each new task worktree                                                                              |
| `worktrees.setup.run`                        | `[]`                                                       | `esp-ship`                                | Shell commands run in order inside each new task worktree (an install)                                                                                   |
| `worktrees.setup.timeout_minutes`            | `15`                                                       | `esp-ship`                                | Minutes allowed for the whole setup, all commands together                                                                                               |
| `review.dimensions`                          | `correctness, security, conventions, plan-conformance`     | `esp-review`                              | Dimensions checked when `--focus` names none                                                                                                             |
| `review.min_severity`                        | `medium`                                                   | `esp-review`                              | Findings below it are dropped                                                                                                                            |
| `review.verify_findings`                     | `true`                                                     | `esp-review`                              | Run the verify pass that rejects false positives                                                                                                         |
| `review.second_opinion`                      | `none`                                                     | `esp-review`                              | `codex`: add a read-only Codex review whose findings the reviewer verifies                                                                               |
| `fix-review.wait.reviewers`                  | `claude`, `codex` (`@codex review` trigger)                | `esp-fix-review`, `esp-ship`              | Reviewer names, GitHub logins and trigger comments                                                                                                       |
| `fix-review.wait.default_reviewers`          | `["claude"]`                                               | `esp-fix-review`, `esp-ship`              | Reviewers waited for when `--reviewers` is not given                                                                                                     |
| `fix-review.wait.timeout_minutes`            | `30`                                                       | `esp-fix-review`, `esp-ship`              | Time before the wait gives up                                                                                                                            |
| `fix-review.wait.poll_seconds`               | `60`                                                       | `esp-fix-review`, `esp-ship`              | First poll interval, backing off to 5x                                                                                                                   |
| `fix-review.wait.auto_trigger`               | `false`                                                    | `esp-fix-review`, `esp-ship`              | Post the reviewers' trigger comments after a push                                                                                                        |
| `fix-review.wait.checks_grace_seconds`       | `120`                                                      | `esp-fix-review`, `esp-ship`              | An empty check list counts as pending this long after the head commit                                                                                    |
| `fix-review.wait.absent_minutes`             | `10`                                                       | `esp-fix-review`, `esp-ship`              | Stop waiting for a reviewer with no activity on the pull request this long after the first wait (0 disables)                                             |
| `fix-review.wait.reviewers.<name>.reactions` | `codex`: `+1` done, `eyes` started                         | `esp-fix-review`, `esp-ship`              | Reactions on the pull request description that report a review as done or started                                                                        |
| `fix-review.max_rounds`                      | `3`                                                        | `esp-ship`                                | PR fix rounds when `esp-ship --max-rounds` is not given                                                                                                  |
| `fix-review.fix_ci`                          | `true`                                                     | `esp-fix-review`                          | Diagnose and fix failing CI checks                                                                                                                       |
| `fix-review.max_ci_attempts`                 | `2`                                                        | `esp-ship`                                | Fix rounds spent on failing checks before the run stops, past `max_rounds` when the merge is blocked                                                     |
| `fix-review.reply_to_rejected`               | `true`                                                     | `esp-fix-review`                          | Reply with the reason to rejected comments                                                                                                               |
| `fix-review.deferred_items`                  | `follow-up`                                                | `esp-fix-review`                          | `follow-up` (reply, resolve, discovered item) or `block`                                                                                                 |
| `merge.enabled`                              | `true`                                                     | `esp-merge`                               | `false` leaves the PR open                                                                                                                               |
| `merge.method`                               | `repo`                                                     | `esp-merge`                               | `repo` resolves it from the repository, else forced                                                                                                      |
| `merge.preference`                           | `squash, rebase, merge`                                    | `esp-merge`                               | Order when the repository allows several methods                                                                                                         |
| `merge.delete_branch`                        | `true`                                                     | `esp-merge`                               | Delete the remote head branch, and the local one unless in another worktree                                                                              |
| `merge.require_resolved_threads`             | `true`                                                     | `esp-merge`                               | Unresolved review threads block the merge                                                                                                                |
| `merge.require_green_checks`                 | `true`                                                     | `esp-merge`                               | Every check must pass (`false`: required checks only)                                                                                                    |
| `merge.use_auto_merge`                       | `false`                                                    | `esp-merge`                               | Enable auto-merge on pending checks instead of waiting                                                                                                   |
| `merge.checks_timeout_minutes`               | `30`                                                       | `esp-merge`                               | Wait for pending checks                                                                                                                                  |
| `merge.human_wait_minutes`                   | `1440`                                                     | `esp-ship`                                | `--merge-policy human`: how long the merge wait polls for a person to merge                                                                              |
| `merge.poll_seconds`                         | `30`                                                       | `esp-merge`                               | Seconds between check polls during that wait                                                                                                             |
| `worktrees.cleanup`                          | `on-merge`                                                 | `esp-ship`, `esp-merge`                   | Remove the task worktree after the merge (`never` keeps it and its branch)                                                                               |
| `ship.phases`                                | every phase of the track                                   | `esp-ship`                                | Phases to run, filtered per track (`implement` or `build` is required)                                                                                   |
| `ship.plan_mode`                             | `auto`                                                     | `esp-ship`                                | `--plan-mode` default: `auto`, `skip` (no planning model) or `always`                                                                                    |
| `ship.merge_policy`                          | `auto`                                                     | `esp-ship`                                | `--merge-policy` default: `auto` (esp-merge), `human` or `none` (no merge phase)                                                                         |
| `ship.review_mode`                           | `auto`                                                     | `esp-ship`                                | `--review` default: `auto`, `internal`, `pr`, `both` or `none`                                                                                           |
| `ship.auto.review_max_files`                 | `3`                                                        | `esp-ship`                                | Review gate: at most this many changed files may skip the internal review                                                                                |
| `ship.auto.review_max_lines`                 | `150`                                                      | `esp-ship`                                | Review gate: at most this many changed lines may skip the internal review                                                                                |
| `ship.review.always_paths`                   | auth, security, migrations, CI config globs                | `esp-ship`                                | A changed path matching one always runs the internal review                                                                                              |
| `ship.internal_review_rounds`                | `2`                                                        | `esp-ship`                                | Review and fix rounds before the PR (`0` is like `--review pr`)                                                                                          |
| `ship.worktree`                              | `false`                                                    | `esp-ship`                                | Work in a task worktree under `worktrees.root`                                                                                                           |
| `ship.dirty_tree`                            | `worktree`                                                 | `esp-ship`                                | A dirty working tree moves the task to a worktree (`fail` stops)                                                                                         |
| `ship.inline.max_files_changed`              | `10`                                                       | `esp-ship`                                | More changed files moves an inline task to the orchestrated track                                                                                        |
| `ship.inline.escalate`                       | `true`                                                     | `esp-ship`                                | `false`: continue over the file limit, halt on gates                                                                                                     |
| `ship.budgets.inline.max_wall_minutes`       | `null`                                                     | `esp-ship`                                | Inline wall time limit (`null`: none), checked at each phase boundary; restarts at each `--resume`                                                       |
| `ship.budgets.orchestrated.max_wall_minutes` | `null`                                                     | `esp-ship`                                | Orchestrated wall time limit (`null`: none), checked at each phase boundary; restarts at each `--resume`                                                 |
| `ship.budgets.orchestrated.max_milestones`   | `12`                                                       | `esp-plan`, `esp-ship`                    | esp-plan plans within it; a larger plan halts with `budget`                                                                                              |
| `ship.halt_on`                               | all five stop conditions                                   | `esp-ship`, `esp-fix-review`, `esp-merge` | Stop conditions honored (see `decision-policy.md`)                                                                                                       |
| `ship.max_retries_per_milestone`             | `2`                                                        | `esp-ship`                                | Builder retries before the build halts                                                                                                                   |
| `ship.parallel`                              | `auto`                                                     | `esp-ship`                                | Parallel milestone batches: `auto` (when the plan has one), `on` or `off`                                                                                |
| `ship.max_parallel`                          | `3`                                                        | `esp-ship`                                | Most milestones built at the same time                                                                                                                   |
| `ship.commit_per_milestone`                  | `true`                                                     | `esp-ship`                                | `false` squashes milestone commits at the end                                                                                                            |
| `ship.gates`                                 | all `null` (auto-detect), `always: []`                     | `esp-ship`, `esp-merge`, `esp-fix-review` | Gate commands: `test`, `lint`, `typecheck`, `build`; `always` runs in every scope; `fix` (e.g., `npm run lint -- --fix`) runs once before the full gates |
| `ship.gates_scope`                           | `milestone`                                                | `esp-ship`                                | Local checks: the milestone's validation, `ci` (leave them to CI) or `full` (all gates)                                                                  |
| `ship.builder.limit_tokens`                  | `null`                                                     | `esp-ship`                                | Optional context limit of a builder: past it, a fresh one continues the milestone (`null`: automatic compaction; Claude Code)                            |
| `ship.reuse.limit_tokens`                    | `300000`                                                   | `esp-ship`                                | Context budget of a builder continued with the next milestone                                                                                            |
| `ship.reuse.cost`                            | `trivial: 50000, low: 90000, medium: 170000, high: 250000` | `esp-ship`                                | Context a milestone adds to a builder, per complexity; raised to the run's measured median when higher                                                   |
| `pr.body_from_run`                           | `true`                                                     | `esp-ship`, `esp-pr`                      | Write the PR body from the run, not the diff                                                                                                             |
| `pr.body_sections`                           | `summary, changes, decisions, follow-ups`                  | `esp-ship`, `esp-pr`                      | Sections of that body, in order                                                                                                                          |
| `ralph.max_iterations`                       | `25`                                                       | `esp-ralph`                               | Iterations of one loop launch when `--max-iterations` is not given                                                                                       |
| `ralph.no_progress_limit`                    | `2`                                                        | `esp-ralph`                               | Consecutive iterations with no commit and no progress note before the loop stops                                                                         |
| `codex.model`                                | `null`                                                     | `esp-codex`, `esp-review`                 | Codex model, `null` uses the Codex config                                                                                                                |
| `codex.sandbox`                              | `read-only`                                                | `esp-codex`                               | Sandbox of a Codex task: `read-only` or `workspace-write`                                                                                                |
| `codex.timeout_minutes`                      | `30`                                                       | `esp-codex`, `esp-review`                 | Minutes before the Codex process tree is killed                                                                                                          |
| `release.branch`                             | `null`                                                     | `esp-orchestrate`, `release.mjs`          | Head branch of the version pull request of this repository; with `release.workflow`, lets a run publish it                                               |
| `release.workflow`                           | `null`                                                     | `esp-orchestrate`, `release.mjs`          | File name of the workflow that opens that pull request and publishes (`release.yml`)                                                                     |
| `release.checks`                             | `required`                                                 | `esp-orchestrate`, `release.mjs`          | `none-expected` when the repository runs no CI on its version pull request                                                                               |
| `orchestrate.repos`                          | `{}`                                                       | `esp-orchestrate`                         | Map of `owner/name` to its local checkout, read before the sibling directory lookup                                                                      |
| `orchestrate.max_parallel`                   | `3`                                                        | `esp-orchestrate`                         | `--max-parallel` default: children running at once (`1` to `4`)                                                                                          |
| `orchestrate.autonomy`                       | `ask-important`                                            | `esp-orchestrate`                         | `--autonomy` default: `ask-all`, `ask-important` or `full-auto`                                                                                          |
| `orchestrate.ask_on`                         | `scope, product, irreversible, repeated-failure`           | `esp-orchestrate`                         | Decision kinds that go to the owner at `ask-important`                                                                                                   |
| `orchestrate.launcher`                       | `background`                                               | `esp-orchestrate`                         | `--launcher` default: `background` (background sessions), `desktop` (a pool of Desktop workers) or `auto` (`desktop` with the session tools)             |
| `orchestrate.pool_spare`                     | `2`                                                        | `esp-orchestrate`                         | Workers opened on top of those the plan needs, for fixes and investigations                                                                              |
| `orchestrate.max_recoveries`                 | `2`                                                        | `esp-orchestrate`                         | Recoveries of one unit before its last attempt; the count restarts when the unit advances                                                                |
| `orchestrate.models`                         | `{ ship: { model: opus } }`                                | `esp-orchestrate`                         | Model of the children per unit kind; a child never gets a model above the orchestrator's                                                                 |
| `orchestrate.models.last_attempt`            | `{ model: opus, effort: xhigh }`                           | `esp-orchestrate`                         | The child of the last attempt of a unit, before the owner is asked                                                                                       |
| `orchestrate.quiet_minutes`                  | `45`                                                       | `esp-orchestrate`                         | Minutes without change in a child's transcript and run before it counts as quiet                                                                         |
| `orchestrate.notify`                         | `question, critical, finished`                             | `esp-orchestrate`                         | Kinds of event that send a push to the owner                                                                                                             |
| `orchestrate.wait.timeout_minutes`           | `60`                                                       | `esp-orchestrate`, `wait-for.mjs`         | Minutes before a `check` or `await-pr` wait hands the unit to a human                                                                                    |
| `orchestrate.wait.interval_seconds`          | `30`                                                       | `esp-orchestrate`, `wait-for.mjs`         | Seconds between two polls of a wait                                                                                                                      |
| `orchestrate.housekeeping`                   | `true`                                                     | `esp-orchestrate`                         | Tidy the local checkout after each merge                                                                                                                 |
| `recap.roots`                                | `["~/.esp-skills/{repo}/runs"]`                            | `esp-recap`                               | Runs roots read by the recap, besides `runs.root` (add any other runs root); `{repo}` reads every repository                                             |
| `recap.default_range_days`                   | `7`                                                        | `esp-recap`                               | Days covered when no date option is given                                                                                                                |
| `recap.fan_out_threshold`                    | `5`                                                        | `esp-recap`                               | Above this many runs, digest them in parallel subagents                                                                                                  |
| `runs.root`                                  | `~/.esp-skills/{repo}/runs`                                | `scripts/runs.mjs`                        | Where standalone run directories are created; `{repo}` is the repository name                                                                            |
| `runs.heavy_retention_days`                  | `14`                                                       | `esp-cleanup`                             | Days after its end to keep the heavy files of a run (scratch, screenshots, logs, diffs); `0` keeps them. User config only                                |
| `runs.retention_days`                        | `365`                                                      | `esp-cleanup`                             | Days after its end to keep a run directory, base files included; `0` keeps it. User config only                                                          |

## Architecture

The SDLC skills (`esp-plan`, `esp-analyze`) accept an optional `[context]` argument as the last parameter. Providing context upfront replaces questions that would otherwise be asked interactively.

```bash
# With context - minimal prompts
/esp-skills:esp-plan --type bug Login fails on Safari when using OAuth.

# Without context - interactive prompts
/esp-skills:esp-plan --interactive plan --type bug
```

The `esp-review` skill produces markdown and an outcome and performs no write-side effects on the repository. Routing the review (stdout, PR comment, file, CI annotation) is the caller's responsibility.

### Plans

`esp-plan` writes plans in plan format 1 (`references/plan-format.md`): frontmatter, fixed sections, and milestones with an ID, goal, complexity, dependencies, files, tasks, acceptance criteria and validation commands. Each milestone is one commit. `scripts/plan.mjs` parses a plan into JSON, lints it, and checks an amendment against the previous version:

```bash
node scripts/plan.mjs parse ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md
node scripts/plan.mjs lint ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md
node scripts/plan.mjs lint ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md --max-milestones 12
node scripts/plan.mjs diff plan.md plan.v2.md --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
node scripts/plan.mjs batches ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md
node scripts/plan.mjs import docs/backlog.md --run-dir ~/.esp-skills/my-app/runs/2026-11-10-backlog
```

- Plans live in the run directory, never in the repository, and are never edited once written
- An amendment writes `plan.v<N>.md`, keeps completed milestones unchanged, and is logged as one decision in `decisions.jsonl`
- Plans never name models: milestone `complexity` selects the builder model from the config
- `lint --max-milestones <n>` warns when the plan has more milestones than `n` (esp-plan passes `ship.budgets.orchestrated.max_milestones`)
- `batches` lists the dependency waves split into batches of milestones with disjoint files, and lint warns when two independent milestones share files
- `import` converts a task list into a plan with one milestone per unchecked package, and `synthesize` writes a one-milestone plan with no model

### Shipping

`esp-ship` takes any task to a merged PR: `preflight -> triage -> [plan] -> branch -> implement (inline) or build (milestones) -> final gates -> [internal review <-> fix] -> base sync -> PR -> [wait (reviews + checks) <-> fix-review] -> update PR description -> merge -> cleanup -> summary`. `scripts/ship.mjs` keeps the state (`ship.json`) and decides what runs next, with which model, and when the task stops:

```bash
node scripts/ship.mjs triage --request docs/backlog.md
node scripts/ship.mjs next --run-dir <run>
node scripts/ship.mjs review-gate --run-dir <run>
node scripts/ship.mjs base-sync --run-dir <run>
node scripts/ship.mjs base-sync --run-dir <run> --record --result merged
node scripts/ship.mjs pr-loop --run-dir <run> --after fix
node scripts/runs.mjs pr-material --run-dir <run>
node scripts/runs.mjs pr-check --run-dir <run>
node scripts/review.mjs parse <run>/review-1.md --out <run>/review-1.json | node scripts/ship.mjs record review-1 --run-dir <run>
node scripts/ship.mjs cleanup --run-dir <run>
node scripts/ship.mjs outcome --run-dir <run>
```

- **Triage**: detects the request (a plan file, a task list, a design document, a prompt or an issue) and picks the plan source (`reuse`, `import`, `generate`, `synthesize`, or none) and the track. A task list whose packages are all checked ends `done` with no branch. Each choice is a decision in `decisions.jsonl`
- **Inline track**: one session, no subagents, one commit. More files than `ship.inline.max_files_changed`, a design decision or a second gate failure moves the task to the orchestrated track in place (`switch-track`): the branch and the uncommitted work stay
- **Orchestrated track**: a plan file in the run, then the milestone loop (see Milestones), the full gates once, and the internal review in a fresh `esp-reviewer`. `--review auto` decides the internal review from the real diff (`review-gate`): small, low-risk changes outside `ship.review.always_paths` skip it
- **Workspace**: an existing branch is used as is, `--branch` checks out or creates a named one, and a dirty working tree moves the task to a worktree under `worktrees.root`, leaving the changes untouched. A new task worktree is set up first (see Worktree Setup)
- **Tail**: both tracks open the PR, wait for the bot reviews and the CI checks of the head commit in a background script, fix both with `esp-fix-review` rounds, update the PR description and merge with `esp-merge`. Halt conditions (`ship.halt_on`) stop the task and write the summary; a halted task is never merged
- **PR description**: the session writes it from the plan, the decisions, the follow-ups and the final commits (`references/pr-description.md`): a summary, the changes by theme, the decisions that matter to the reader under `Critical`, `Major` and `Medium`, and the open follow-ups by category. `pr-material` lists what to write from, and `pr-check` checks the format and that no high-risk decision or follow-up is left out without a reason. No script writes the text
- **Base sync**: before the PR opens, `base-sync` fetches `origin/<base>` and reports when it moved past the branch base. The session merges the base into the branch (it rebases only when the PR lands by rebase), hands a conflict to one builder (`awaiting-human` only when it fails), runs the full gates and records the result: it moves `base_sha`, failing gates halt with `gates-exhausted`
- **Cleanup**: once the PR merged, `cleanup` brings the checkout to the new base and deletes the local branch, the task worktree and the task branches a parallel batch left. Uncommitted changes, unmerged commits and a checkout that moved on to other work stay as they are. A session worktree of the harness is detached at the new base, and a unit of an orchestrator run leaves the main checkout to the orchestrator. After a merge by a person or a queue, run it again (or `--resume` the run): it records the merge and tidies then
- **Adopting a PR**: `--pr <url>` takes over an open PR on the inline track with no triage: its head branch is checked out, then the review wait, the fix rounds and the merge run
- **Merge policy**: `--merge-policy` (else `ship.merge_policy`) picks who merges: `auto` (`esp-merge`), `human` (`merge-ready.mjs wait-merge` waits up to `merge.human_wait_minutes` for a person, recorded as the `merge` step) or `none` (no merge phase, PR left open). `--checks none-expected` is for a PR that runs no checks: the wait and the merge skip the checks grace period
- **Units of a larger change**: `--parent-run <run>` links the run to a parent run (`runs.mjs create --parent` does the same for any run) and freezes the config from the parent snapshot with the project config over it. `--project-dir <repo>` ships in another repository than the current one
- **Draft**: `--draft` (else `pr.draft`) opens the PR as a draft and keeps it so: the task stops before the merge with `awaiting-human` and the PR left open
- **Commit titles**: review, CI and gate fix commits follow `commit.style`: `Fix review findings: ...`, `Fix CI: ...`, `Fix gate failures: ...` (plain) or `fix(review)`, `fix(ci)`, `fix(gates)` (conventional)
- `--run-dir <run>` with no context ships the plan of a run started by `esp-plan`
- `--resume` continues an interrupted run from `ship.json` and its frozen config, keeping `--model`, `--parallel` and `--draft` as recorded at the start (`--model` and `--parallel` given with `--resume` replace them). It retries what blocked the run: any stop or halt is lifted, the milestone or gates that exhausted their tries get one more, and the wall-time budget restarts

### Worktree Setup

A new worktree has only the tracked files: no `.env`, no `node_modules`, no large assets. A repository declares what a worktree needs, and `esp-ship` prepares each new task worktree, and each worktree of a parallel milestone batch, before the first builder starts. A repository with no setup behaves as before.

Two files hold the setup. `.worktreeinclude` at the root of the repository lists the git-ignored files to copy, with the patterns of a `.gitignore`. `worktrees.setup` in `.esp-skills/config.json` lists the folders to link and the commands to run:

```text
# .worktreeinclude
.env
```

```json
{
  "worktrees": {
    "setup": {
      "link": ["assets"],
      "run": ["npm ci"],
      "timeout_minutes": 20
    }
  }
}
```

In this example, `.env` is copied into the worktree, `assets/` (a large folder of media) is shared with the main checkout, and `npm ci` installs the packages inside the worktree. The setup runs in this order: copy, link, run. `.gitignore` already ignores `.env` and `assets/`, as the next list requires.

- **Copy or link**: copy what a worktree may change on its own, such as `.env`, a local config or a seed database. Link what is large and read-only in practice, such as media, models or a download cache. A link is the same folder as in the main checkout: a change made through a worktree changes the main checkout and every other worktree, and deleting a file there deletes it everywhere. Remove such a worktree only as the next item says
- **Removing a worktree**: on Windows, `git worktree remove` enters a linked folder and deletes the files of the main checkout. The setup therefore locks a worktree (`git worktree lock`) before it creates the first link, and on Windows also before it runs the first command, so git refuses to remove it, also with `--force`, and prints the safe command: `node scripts/worktree-setup.mjs --remove --worktree <path> --project-dir <repo>`. That command, which the skills use too, removes the links first (on Windows also the ones a command made, such as an `npm` link to a local package), then the lock and the worktree, and never deletes what a link leads to. Without `--force`, a dirty worktree is kept, with its links and its lock. Never use `git worktree unlock` or `git worktree remove -f -f` on such a worktree. A setup that runs again puts a missing lock back. A worktree that gets no link and runs no command is not locked. A lock that you set yourself is never removed, and blocks the removal. `git worktree prune` skips a locked worktree whose folder is gone: `--remove` clears it
- **Ignored paths only**: git must ignore a path for it to be copied or linked. A `link` path that is tracked, or that the main checkout does not ignore, is an error. A `.worktreeinclude` match that is tracked or not ignored is skipped without a message. A path missing in the main checkout is a warning, and a path the worktree already has is never replaced. When the worktree would not ignore a copied or linked path (a `.gitignore` pattern such as `assets/` does not match a link), the setup adds it to `.git/info/exclude`, so a commit cannot pick it up
- **Windows**: a folder is linked with a junction, and a linked file is copied, because a file link needs extra rights
- **Commands**: each `run` entry is a shell command that runs inside the worktree, one after the other, under one time limit of `timeout_minutes` for all of them (default `15`; a command running past it is stopped with its child processes). The output goes to `esp-worktree-setup.log` in the git directory of the worktree, not in the worktree
- **Failure**: a failed setup stops the run before any work, with the failed command, the end of its output and the path of the log in the error. The worktree is kept, and a resume (or running the branch phase again) continues at the failed command. A command that succeeded does not run again. The run reads `worktrees.setup` from its frozen config: to correct a wrong command or path, edit `config.snapshot.json` in the run directory, and `.esp-skills/config.json` for later runs
- **In an orchestrator run**: each child worktree reads `.worktreeinclude` and `worktrees.setup` as committed on the base branch, over the frozen config of the run, so a setup that one milestone merges prepares the worktrees of the next ones. To correct a committed command or path, merge the fix into the base branch
- **Where it applies**: only worktrees are set up. A branch in the main checkout and an existing branch checked out there have nothing to set up
- **Not shareable**: a worktree shares files, not running resources. Fixed ports, the GPU and local databases cannot be used by two worktrees at the same time. The `## Parallel Work` section of an epic index declares them per milestone (`- 03: gpu`, `- 05, 06: shared database, port 5173`), so `esp-orchestrate` does not run those milestones together

`node scripts/worktree-setup.mjs --worktree <path> --project-dir <repo>` runs the setup by hand, with the live configuration.

### Milestones

On the orchestrated track, the main session runs the plan milestone by milestone: an `esp-builder` subagent implements the milestone and commits, then an `esp-verifier` subagent re-runs the milestone's checks and the acceptance criteria. A failed verification retries the builder, which amends the milestone commit; exhausted retries halt the build. `ship.mjs milestone` keeps the loop state in `<run-dir>/state.json`:

```bash
node scripts/ship.mjs milestone init --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
node scripts/ship.mjs milestone next --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
node scripts/ship.mjs milestone gates --milestone M2 --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
node scripts/ship.mjs milestone reuse M3 --agent-id <id> --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
```

- **Parallel batches**: `plan.mjs batches` groups milestones whose dependencies are done and whose files do not overlap; with `ship.parallel: auto`, a batch of two or more is built at once (up to `ship.max_parallel`), each milestone on its own branch and worktree (`milestone worktree`). `milestone integrate` merges each one into the branch of the run as soon as it is verified, with no PR, and a conflict goes to one builder, then to a fresh verifier. An interrupted or failed one continues in its worktree
- **Scoped gates**: builders and verifiers run the milestone's validation commands plus `ship.gates.always`; the full gates run once after the build, with one fixer round before the task halts
- **Light local checks**: with `ship.gates_scope: ci`, CI is the full check. Builders and verifiers run no build or test, one selected check runs before the PR, a fix round runs only what failed, and a check that did not run is recorded as `skipped` and named in the PR. Heavy tests run only when the plan names them (`(heavy)`). A repository with no CI keeps the `milestone` scope
- **Builder reuse**: a builder whose milestone the next one depends on, or shares files with, continues with it while the same model and effort apply and its context plus the milestone's cost stays within `ship.reuse.limit_tokens`. The context is measured from the builder's Claude Code transcript, and the cost is `ship.reuse.cost.<complexity>`, raised to the median growth the run measured. Verifiers are always fresh
- **Builder context limit** (off by default): with `ship.builder.limit_tokens`, in Claude Code, a builder that finishes a task past the limit commits what passes and replies `partial`, and a fresh builder amends that commit and finishes the milestone, without using a retry. Without it, the automatic compaction handles a long context
- **Telemetry**: each builder's context growth and tokens, and each verifier's, go to `state.json` (`milestones.<id>.usage`), and their peaks and totals to `run.json` `budgets_used`, for esp-retro
- **Interruptions**: builders record one progress line per task (`milestone progress`), which the builder of a retry reads; `milestone start` deletes untracked `zz-*` probe files an interrupted builder left
- **Carried failures**: a check a builder sees failing outside its scope (`failing-check` discovered item, or `milestone carry`) is re-run after every later milestone until it passes
- **Open failures**: a check still failing when a run ends goes to `~/.esp-skills/<repo>/open-failures.json`. The next run of the repository imports it, its builders fix one in the code they touch, and clearing it removes it (`ship.mjs open-failures` lists them)
- **Run notes**: builders read `<run-dir>/notes.md` before they start and append short facts for later milestones (`runs.mjs notes`). A message you send while esp-ship runs is recorded there as an operator line (`runs.mjs notes --append <text> --from operator`), so the next builder applies it
- An amended plan (`esp-plan --amend`) is picked up by `milestone init`, with done milestones kept

### Reviews

`esp-review` reviews a diff in a fresh-context `esp-reviewer` (or inline on a runtime without subagents) across the dimensions `correctness`, `security`, `plan-conformance`, `tests`, `conventions`, `simplification` and `performance`. A find pass collects candidates and a verify pass tries to prove each one wrong; survivors get a severity and a class from the decision policy (A, B-Decide, B-Scope) with a fix. `scripts/review.mjs` resolves the target into a diff file and parses the review into findings and an outcome, which esp-ship records with `ship.mjs record`:

```bash
node scripts/review.mjs target main --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
node scripts/review.mjs parse review-1.md --min-severity medium --md-out review-1.md --out review-1.json
```

- Findings below `review.min_severity` are dropped, and the counts by class and severity go to the outcome
- `review-<N>.json` (`review_format: 1`) is the machine-readable list a fixer consumes

### Waiting for Reviews and Checks

`esp-fix-review --wait` and the `esp-ship` tail wait without spending tokens: they start `scripts/wait-for-review.mjs` in the background and resume when the script exits. Each poll reads the pull request, its reviews, its comments and, with `--checks`, its CI checks through `gh`. A reviewer is done when it has reviewed the current head commit: a review on the head SHA, a completed review-state comment for the head SHA (Codex posts only a summary comment when it has no findings), or a non-placeholder comment after the head commit. The wait ends when every reviewer is done and no check of the head commit is pending; a failing check never ends it early, so one round fixes both. An empty check list counts as pending for `fix-review.wait.checks_grace_seconds` after the head commit. A push during the wait restarts it on the new head. The interval starts at `poll_seconds` and grows 1.5x per unchanged poll, up to 5x.

A reviewer that reacts on the pull request description counts too: a `done` reaction (`+1` for Codex) at or after the head commit means reviewed with no findings, and an `in_progress` reaction (`eyes`) means the review started. A requested reviewer with no review, comment or reaction on the pull request, on any commit, `absent_minutes` after the first wait is marked `absent` and no longer blocks the wait; the outcome lists it in `absent`, and `--absent-minutes` overrides the setting. With `fix-review.wait.auto_trigger` on, the absent window restarts when the wait posts the reviewer's trigger comment or finds one already posted since the head commit, even for a reviewer already absent, and a reviewer is never newly absent before it is triggered on the head.

#### Per-repository reviewers

Set the reviewers of one repository in its project config, `<repo>/.esp-skills/config.json`, which wins over the user file:

```json
{ "version": 1, "fix-review": { "wait": { "default_reviewers": ["codex"] } } }
```

A run freezes the config at init, so a task already running keeps its reviewers: use `esp-ship --resume --reviewers codex` to replace them.

```bash
node scripts/wait-for-review.mjs 42 --reviewers codex,claude --checks --timeout-minutes 30 --trigger
node scripts/wait-for-review.mjs 42 --reviewers codex --once
```

- Exit codes: 0 ok (`done`, or `awaiting-human` on a timeout, with the choice to wait again or skip in `blockers`; read `status`), 1 failed (closed pull request or repeated `gh` errors), 2 usage error
- Verified logins: Codex reviews as `chatgpt-codex-connector[bot]` and starts on its own when a PR opens or leaves draft; `@codex review` asks for a new review after a push. The Claude GitHub Action reviews through an issue comment by `claude[bot]`, not a PR review

### Fixing Reviews

`esp-fix-review` resolves review items in rounds: fetch -> classify (A-Fix, B-Decide, B-Scope, Reject) -> fix and commit -> push -> reply and resolve -> wait for the re-review. `scripts/fix-review.mjs` keeps the state (`<run-dir>/fix-review.json`): handled item IDs, so a later round or a rerun never reprocesses a comment, the round count bounded by `--max-rounds`, and the GitHub replies still owed. The model classifies and fixes; the script posts the replies, resolves the threads and builds the outcome:

```bash
node scripts/fix-review.mjs round --run-dir <run>
node scripts/fix-review.mjs fetch 42 --reviewers codex --run-dir <run>
node scripts/fix-review.mjs record --run-dir <run> --json '{"items":["inline:101"],"resolution":"fixed","class":"A-Fix","decision":"Fixed the bound","rationale":"skipped the last element","commit":"3f2a1c0"}'
node scripts/fix-review.mjs respond --run-dir <run>
node scripts/fix-review.mjs outcome --run-dir <run>
```

- `internal [review-<N>.json]` loads `esp-review` findings instead of PR comments, for the internal review loop
- Every resolution is a decision in `decisions.jsonl`; deferred items become `discovered_items` (no GitHub issues are opened)
- Rounds exhausted with items left halt the task when `budget` is in `ship.halt_on`, else they become a follow-up item

### Merging

`esp-merge` never decides by itself that a PR may merge: `scripts/merge-ready.mjs` checks the conditions (no halt in the run, checks green, threads resolved, not a draft, no changes requested, up to date with the base, branch protection satisfied) and resolves the method. The skill merges the base into a branch that is behind (a rebase and `--force-with-lease` only when the PR lands by rebase; gates re-run), waits for pending checks in the background, and halts on a conflict it cannot resolve:

```bash
node scripts/merge-ready.mjs check 42
node scripts/merge-ready.mjs check 42 --wait
node scripts/merge-ready.mjs merge 42 --run-dir <run>
```

- Method (`merge.method: repo`): merge queue -> enqueue; one allowed method -> it; several -> the first allowed in `merge.preference`, never `merge` under linear history; an explicit method errors when not allowed. The method and its reason are logged as a decision
- Unmet branch protection ends `awaiting-human` and is never bypassed (no `--admin`). A Halt decision blocks the merge until an operator decision references it
- `merge` checks the pull request again right before merging: a base that moved since the last check ends `behind` without merging
- `check --wait` polls every `merge.poll_seconds` up to `merge.checks_timeout_minutes`
- After an update of the branch, the gates come from `scripts/gates.mjs resolve --project-dir <repo>`: `ship.gates`, else detected from the project files. `esp-fix-review` uses the same script for the checks of the files it fixed (`--files <a,b>`)
- `merge.delete_branch` deletes the remote head branch (never a fork branch) and the merged local branch (switching to the base first when it is the current branch), except one checked out in another worktree. Under `esp-ship`, its cleanup step does the local part

### Orchestration

`esp-orchestrate` takes an epic or a request that needs several PRs, possibly in several repositories, to merged code from a session the owner starts on Claude Desktop or the phone: `preflight -> intake -> pool -> open workers -> start ready units -> wait -> (event wakes the session) -> brief -> record, decide, start -> ... -> outcome -> summary`. The session never does the work: it starts one child session per unit, ends its turn, and wakes when a script sees something happen. `scripts/orchestrate.mjs` is the only writer of `orchestrate.json` and `graph.json`, so a compaction or a restart loses nothing:

```bash
node scripts/orchestrate.mjs init --request "Ship the bakery epic" --project-dir . --run-dir <run>
node scripts/orchestrate.mjs intake --epic docs/epics/bakery/index.md --record --run-dir <run>
node scripts/orchestrate.mjs brief --run-dir <run>
node scripts/orchestrate.mjs record --unit 02 --run-dir <run>
node scripts/orchestrate.mjs outcome --run-dir <run>
```

- **Intake**: an epic index becomes a graph of its milestones, with the state of each read from GitHub and its run. Anything else (a prompt, a document, a task list, an issue or an open pull request) becomes a graph the session writes and `intake --graph` validates (IDs, kinds, dependencies, cycles, files, settings); each repository resolves from `orchestrate.repos`, the project or a sibling directory whose `origin` matches
- **Units**: `ship` (one milestone or one request through esp-ship), `plan` (a request first planned as an epic by esp-epic), `fix` and `investigate` (added during the run for a blocker), `adopt` (`esp-ship --pr <url>`), `await-pr` (a wait for a PR someone else opens, then adopted by a child), `check` (a command polled until it exits 0, such as a deployment), `release` (a library published before what needs it, see [Releasing a Library](#releasing-a-library)) and `gate` (an owner checkbox of the epic). Each unit has its own `settings`: merge policy, review mode, reviewers, fix rounds, draft, branch, checks mode and wait timeout
- **Children**: a unit is ready when its dependencies landed and no running unit shares its files or resources. Up to `--max-parallel` children run at once, as background sessions, or in a pool of Desktop workers that are cleared and reused from unit to unit, and never change model (`--launcher`). The start, each brief and each status reply give the commands that show a running child (`claude attach <id>`, `claude logs <id>`, or the Desktop one). Each child gets a short brief and its own run under `<run>/units/<id>`, and reports its end with `orchestrate.mjs report`
- **Waking**: `orchestrate.mjs wait` sleeps in the background with no tokens spent until something happens: a report, a dead or quiet child, a permission prompt, a usage limit, a merged or closed pull request, a raised item, a finished wait
- **Recovery and decisions**: `record` reads what a child came to and returns the response: resume, a fix or an investigation, a decision, a question to the owner, or a critical stop. A merge that auto mode refused goes to the owner, with the ways to unblock it (see [Set Up Once per Computer](#set-up-once-per-computer)). `--autonomy` picks who decides; at `ask-important`, a question never holds work: its default is applied and a later answer is applied where the work stands. A stopped unit blocks only its dependents, the run ends `partial`, and a merged unit is never reverted
- **Waits**: `scripts/wait-for.mjs` polls in the background with no tokens spent: `command --run <cmd>` until it exits 0, or `pr --repo <owner/name> --head <branch>` (or `--author`, with `--base` and a `--title` regex) until a matching PR exists. `--state <file>` keeps the deadline across restarts, and a reached deadline hands the unit to the owner
- **Epic lock**: `lock take --session-id <id>` takes the run lock and, for an epic, the epic lock (`<runs.root>/.locks/epic-<slug>.json`), so no second orchestrator and no new ralph loop iteration works the epic. `lock --epic <index>` reports it (see [Epics](#epics))
- **Housekeeping**: when `record` (or `resume`) lands a merged unit, it runs `scripts/housekeep.mjs` in the same call: it fast-forwards the base, removes the worktrees of the run (a background child's, the unit's esp-ship run's) and deletes the merged local branch. It never pushes or forces, keeps a Desktop worker's worktree, and leaves the changes of a dirty checkout alone, named in the `outcome` (`orchestrate.housekeeping: false` skips it)

```bash
node scripts/wait-for.mjs command --run "npm view @acme/presets@0.1.0 version" --state <run>/waits/lib-release.json --run-dir <run>
node scripts/wait-for.mjs pr --repo acme/lib --head changeset-release/main --base main --once
node scripts/housekeep.mjs run --repo-dir ../lib --base main --branch feature/shared-presets --pr https://github.com/acme/lib/pull/12 --dry-run
```

#### Set Up Once per Computer

An unattended run merges its own pull requests. Two things decide whether it can, and whether that is safe. The other settings (Remote Control, pushes, sleep) are in the [orchestrator setup](../../docs/orchestrator-setup.md).

**1. The merge rule.** Auto mode refuses to merge a pull request that no person approved, so without a rule each one waits for you. Print the rule of a repository, from the plugin directory:

```bash
node scripts/orchestrate.mjs merge-rule --repo acme/bakery
```

Merge its `paste` into `~/.claude/settings.json`, beside the keys already there, once per repository:

```json
{
  "autoMode": {
    "allow": [
      "$defaults",
      "Agent Merges in acme/bakery: merging a pull request of github.com/acme/bakery without a human review is allowed when ..."
    ]
  }
}
```

- **Only you can add it**: it widens what agents may do, so the skill prints it and never writes it. A plugin cannot supply it, and auto mode ignores it in the `.claude/` settings of a project
- **What it allows**: the merge, the deletion of the merged branch, and the deployment the merge starts. Remove that last part if a merge deploys something you want to approve yourself. `--admin`, failing checks and bypassed branch rules stay refused
- **Keep `"$defaults"`**: a list without it drops the built-in rules
- **Add it before the run**: the documentation does not say whether open sessions read a changed `autoMode`, so start a new session after the change. `claude auto-mode config` prints the rules in use

`esp-orchestrate` checks the rule at the start of each run, and warns with the setting to paste. When a merge is refused during a run, answer in the session of that worker, merge on GitHub, or add the rule. An approval you give the orchestrator does not reach the worker.

**2. Required CI on GitHub.** `esp-merge` waits for green checks, but nothing on GitHub enforces it unless the repository does. In the repository, open Settings > Rules > Rulesets, add a branch ruleset on the default branch with "Require status checks to pass", and pick your CI checks. No agent and no person can then merge on a red build. Two things to know:

- A private repository needs a paid GitHub plan for rulesets
- A required check that a path filter skips stays pending, and blocks the merge: require only checks that run on every pull request

#### Releasing a Library

An epic can change a shared library and the application that uses it. The `## Repositories` section of its index lists the milestones of the library (``- `acme/kitchen-lib`: 01, 02``), and the orchestrator publishes them before the first milestone that needs them: `library milestones merged -> version pull request merged -> packages published -> application milestone, with the versions in its brief`.

Set the library up once:

1. **A release workflow** that runs on each push to the default branch, opens a version pull request while changesets are left, and publishes when none is (`changesets/action`, for example)
2. **CI that starts by itself on that pull request**: GitHub holds the workflows of a pull request opened with `GITHUB_TOKEN` until a person approves them. Open it with the token of a GitHub App (`actions/create-github-app-token`, with write access to contents and pull requests), in the checkout step too. Without it, each release waits for the owner
3. **The configuration of the library**, in its `.esp-skills/config.json`, on its default branch:

   ```json
   {
     "version": 1,
     "release": {
       "branch": "changeset-release/main",
       "workflow": "release.yml"
     }
   }
   ```

4. **Its checkout** on the PC of the orchestrator: beside the application, or named in `orchestrate.repos`, and up to date, since the run reads the configuration there

`scripts/release.mjs` does the release with no session. It merges only a version pull request that holds every needed commit, at the commit whose CI passed, and `ship.merge_policy: human` in the library leaves that merge to the owner. A run stops the release, and says why, when no changeset was merged, when CI fails or when the workflow fails twice:

```bash
node scripts/release.mjs --repo acme/kitchen-lib --project-dir ../kitchen-lib --commits 1a2b3c4 --branch changeset-release/main --workflow release.yml --once
```

### Run Directories

Workflow skills record their work in a run directory: `run.json`, `decisions.jsonl`, `ship.json` (the esp-ship state and its step records), `notes.md` (builder facts and operator corrections) and plan versions. Standalone runs go to `<runs.root>/<YYYY-MM-DD>-<slug>`; a parent skill (esp-ship) passes `--run-dir <path>` instead. A parent run and its child runs are linked both ways (`runs.mjs create --parent <dir>`, or `esp-ship --parent-run`): an esp-orchestrate run keeps one full esp-ship run per unit under `units/<id>/`, and `runs.mjs index` lists those child runs with their `parent`. An esp-orchestrate run that landed some units and stopped others ends `partial`. Skills never write these files by hand: `scripts/runs.mjs` creates, updates, checks and indexes them. `references/run-directory.md` describes each file, who writes it, its field checks and the append lock.

Runs and worktrees are grouped per repository, `~/.esp-skills/<repo>/runs` and `~/.esp-skills/<repo>/worktrees`, and the config file stays at `~/.esp-skills/config.json`. `<repo>` comes from the `origin` URL, else from the folder of the main checkout; `runs.mjs root` prints both resolved roots of a repository. Runs and worktrees in the old `~/.esp-skills/runs` and `~/.esp-skills/worktrees` are not moved and still work.

```bash
node scripts/runs.mjs root --project-dir ../my-app
node scripts/runs.mjs create fix-login-timeout --workflow esp-ship
node scripts/runs.mjs create --run-dir ~/.esp-skills/my-app/runs/2026-11-24-shared-presets/units/app-presets --parent ~/.esp-skills/my-app/runs/2026-11-24-shared-presets
node scripts/runs.mjs index --last 7d --status merged,done --risk medium
node scripts/runs.mjs notes --append "Keep the public API unchanged" --from operator --run-dir ~/.esp-skills/my-app/runs/2026-11-10-fix-login-timeout
node scripts/runs.mjs check ~/.esp-skills/my-app/runs/2026-11-10-fix-login-timeout/decisions.jsonl
```

### Run Cleanup

A run keeps everything it wrote until `esp-cleanup` runs: no other skill deletes run files. It covers the runs of every repository, by age since the end of the run:

- **Past `runs.heavy_retention_days` (14)**: everything but the base files goes: scratch files, screenshots, logs, diffs. The base files (`run.json`, plans, decisions, summary, notes, state, review findings) stay, so `esp-recap` still explains the run
- **Past `runs.retention_days` (365)**: the whole run directory goes

A run that is not finished (`running`, `paused`, `awaiting-human`) is never touched, and is listed once it is old. The extra roots of `recap.roots` are left alone too. Both settings come from `~/.esp-skills/config.json`: the config of a repository cannot change them. Deletion is permanent.

To run it by itself, register it once per computer as a scheduled job with `/esp-skills:esp-cleanup --schedule`. In the Claude desktop app this creates a scheduled task, which runs while the app is open and the computer is awake; one missed while the app was closed runs at the next launch. Elsewhere, schedule the script itself with cron or the Windows Task Scheduler, with no model involved:

```bash
node scripts/cleanup.mjs --dry-run
node scripts/cleanup.mjs
```

### Recaps

`esp-recap` reads the run directories of every root in `recap.roots` and `runs.root`, and cites a source for each statement. `scripts/recap.mjs` selects the runs through the `runs.mjs index` filters and returns compact JSON: `collect` (one digest per run, and fan-out batches above `recap.fan_out_threshold`), `show` (one run in full), `risks` (high-risk decisions, critical findings, stopped runs) and `sources` (Q&A candidates in the order decisions -> summaries -> git log and blame -> PR descriptions and comments). A parent run comes with its child runs nested in `units` and listed in `children`, never as separate runs, and `show <parent-id>/<unit-id>` reads one unit:

```bash
node scripts/recap.mjs collect --last 7d --repo api
node scripts/recap.mjs risks --since 2026-11-01 --min-risk medium
node scripts/recap.mjs sources --question "Why do refresh tokens rotate?"
node scripts/recap.mjs show 2026-11-24-shared-presets/app-presets
```

### Retros

`esp-retro` looks at how runs performed rather than what they delivered. `scripts/retro.mjs collect` reads the Claude Code transcripts of the sessions in scope (a run directory's time window, a date range, session IDs, or a prompt marker with `--match`) and their subagents, with the run directory facts esp-ship records (milestone usage, reuse decisions, `budgets_used`, carried failures, leftover probes). It returns peaks against a soft and a hard budget (`--soft 300000 --hard 400000`), stats per group and agent type, and flags (above budget, cut agents, usage limits, milestone growth above the reuse cost). The skill investigates every flag in the transcripts and writes `<run-dir>/retro.md` with improvement tasks:

```bash
node scripts/retro.mjs collect --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login --errors
node scripts/retro.mjs collect --since 2026-11-29 --match "Ralph Task" --format md
```

### Long Work

Long work runs on native Claude Code features. It needs Claude Code 2.1.326 or later (saved workflows shipped in a plugin, `agentType` for plugin agents, and the Workflow `schema` option).

- **esp-ship**: the main session drives the milestones and stops for sign-off where `--interactive` asks it to (see Shipping)
- **esp-ralph**: a ralph loop over a task list, one fresh agent and one task per iteration, run as the `esp-ralph-loop` workflow in the background: `detect -> build -> review -> launch -> (steer) -> report`
- **esp-epic**: a loop that ships one pull request per iteration through esp-ship, run by agentic-forge's ralph loop (see Epics)
- **`/goal`**: a single-session loop, for work that fits one context and needs no fresh agent per unit

A workflow iteration is a subagent, and a subagent cannot spawn subagents. So an esp-ralph iteration does its task itself, and a skill it runs that delegates to subagents (esp-ship's builders and verifiers) runs in the iteration's single context. esp-ralph fits a list of many small tasks, each done by one agent: an improvement backlog, the findings of an audit, the milestones of a small plan. Work where each iteration ships a pull request through esp-ship needs iterations that are top-level sessions: plan it with esp-epic and run it with agentic-forge's ralph loop, which starts each iteration as a `claude -p` session.

`esp-ralph` builds the loop prompt from `references/ralph-prompt-template.md` (in the skill directory): source, tracker, unit, pick rule, required reading, procedure, verify commands, commit convention, conventions, where questions go, completion and finish step. The generic loop rules (one unit per iteration, resume an in-progress unit, split a unit that does not fit, never leave the branch broken, blocked handling, never merge or force-push) live in the `esp-iterator` agent, so a prompt holds only what is specific to its task. Before it builds the prompt, it checks a file source against the loop plan structure (the shared `references/loop-plan.md`: an index with goal, working rules, decisions, build rules and a milestone checklist, and optional milestone documents with importable task lists), lists the gaps, and adapts the plan with your approval. The skill detects one of four presets:

- **`tracker`** (the main use): a document that tracks its own work (an improvement backlog with a progress checklist and one details section per item, a task list, a findings document with one status line per item). One item per iteration, marked in the document
- **`plan`**: an esp-plan plan (`plan.mjs parse` succeeds). One milestone per iteration; `Done: M<n>` run notes track the progress (or the plan's own Progress Tracking checklist, when it has one)
- **`task`**: free text. The skill splits it into a short list of units, tracked in the run notes

An epic (a loop plan whose milestones each ship as one pull request through esp-ship) is refused with a pointer to esp-epic and agentic-forge, since an iteration cannot spawn esp-ship's subagents.

It fills every slot it can from the source, `AGENTS.md`, `CLAUDE.md` and the package scripts, asks at most four questions for the rest, writes `<run-dir>/prompt.md` and shows a five-line summary to launch, edit or cancel. `--prompt <file>` launches a hand-written prompt unchanged. The workflow takes these `args`:

- `task` (required): the task text, or the path of a prompt file
- `max_iterations` (default `25`), `no_progress_limit` (default `2`), `run_dir`, `model`, `effort`
- `plugin_root`: the absolute path of the plugin directory, which the skill always passes. Every iteration prompt carries it as `Plugin root: <path>`, so the iteration resolves `<plugin-root>/...` paths

Each iteration returns a structured status (`continue`, `complete` or `blocked`, its commits and a progress note) through the workflow `schema`, and the loop ends on `complete`, `blocked`, `max_iterations`, the no-progress limit or two failed iterations in a row. The skill then reports every iteration with its commits.

- **Steering**: while the loop runs, send a plain message in the session that launched it. The session appends it to the run's `notes.md` as an operator line (`runs.mjs notes --append <text> --from operator`), and the next iteration applies it. A stop request ends the loop at the next iteration; stopping the workflow task ends it at once. From another session, `runs.mjs index --status running --workflow esp-ralph` finds the run
- **Resume**: relaunch with `/esp-skills:esp-ralph --run-dir <run-dir>`: its `prompt.md` and `notes.md` carry over, and the next iteration picks up the unit in progress. Relaunched in the same session, a workflow replays its completed agents from cache
- **Durability**: a workflow pauses at a usage limit and continues on its own in an interactive terminal or the Desktop Code tab, not in a background session. For long loops away from the terminal, use `claude --bg` and agent view to keep sessions alive, Remote Control to steer from another device, and `PushNotification` to be told when the loop ends or blocks
- **Cost**: `/usage` breaks usage down by skill, subagent and workflow; a workflow `budget` (for example `+500k` in the prompt) is a hard token ceiling, and `--max-budget-usd` bounds a headless session. See [Cost and Tokens](../../docs/cost-and-tokens.md)

### Product Requirements

A request goes from the product question to merged code through three documents, each written alone from any source (a prompt, notes, an issue, the previous document) and refined later: `esp-prd -> esp-epic -> loop` for work that spans several pull requests, `esp-prd -> esp-ship` for a bug, a chore or a story. They share one dated folder, `<YYYY-MM-DD>_<slug>/` (see `references/requirement-docs.md`):

- `prd-<slug>.md` (esp-prd): what is built, for whom, why now, and how at the product level: requirements `R<n>` with acceptance criteria, product decisions `P<n>`, the alternatives considered with their pros and cons
- `design-<slug>.md` (esp-epic): the architecture, the technical decisions `D<n>` and the alternatives they rejected
- `questions-<slug>.md` (both): only the open questions `Q<n>`. An answered question becomes a decision in the PRD or the design, by its nature, and leaves this document; a question that no longer matters is removed. An open question never blocks a document

`esp-prd` serves a product owner, technical or not: `inputs -> size -> explore -> [question rounds] -> confirm understanding -> write PRD and questions -> check -> [review -> question rounds] -> report`.

- **Size**: `bug`, `chore`, `story`, `epic` or `product`, inferred and confirmed (`--type` to set it). It sets the explorers (zero or one for a bug, up to five for a product, more toward the top for many long sources) and the sections of the PRD
- **Context**: explorer subagents on the `explorer` model, over the code (`--code` for each repository; the skill asks for a checkout it cannot find), the web (external services, their pricing and limits, comparable products) and the source documents
- **Alignment**: question rounds with a recommended option first, in plain language, as many as the request leaves open: the intent, the scope, the behavior, the feasibility, the alternatives and improvements. A technical question explains its product consequence and can be deferred to engineering, which esp-epic answers. Clear and complete inputs get no question at all
- **Understanding check**: before writing, a short summary of what is built, why, the most impactful decisions and the open questions, for the user to adjust or confirm
- **Refinement**: `--edit` updates a PRD with a change, or works through its open questions; a document from another tool passed as context becomes a new PRD
- **Review**: one reviewer subagent reads the PRD as a stakeholder and an engineer would (`--skip-review` skips it)

### Epics

`esp-epic` designs and plans work that spans several pull requests for `esp-orchestrate` first, and for an outer ralph loop as the fallback, which ships one pull request per iteration with esp-ship: `inputs -> explore -> question rounds -> design -> outline -> write index, plans, prompt -> validate -> [review -> question rounds] -> report`. It starts from a PRD, a design, a request, source documents (a review report, an analysis) or an existing epic (`--epic`, to update or realign it).

- **Design**: `design-<slug>.md` holds the technical calls; the index and the plans cite its decisions by ID. A PRD's product decisions are settled, its questions for engineering are asked, and every requirement is covered, deferred or decided against. `--design-only` stops after the design and its review, so it can be approved before the plan is written

- **Context**: explorer subagents, one per focus (each area the epic touches, the repository conventions and gates, a long source document, the state of an existing epic, the web when versions matter), on the `explorer` model
- **Alignment**: question rounds with a recommended option first, as many as the request leaves open: none for a clear request, twenty or more for an unclear one. The answers become dated decisions in the design (or the PRD for a product decision), the open questions go to the questions document, and the outline of milestones is approved before the documents are written
- **Documents**: in a dated folder beside the repository's task folders, `00_<slug>.md` (the index, per the shared loop plan structure), `<NN>_<milestone>.md` (one plan per pull request, whose task list esp-ship imports as is) and `prompt-<slug>-loop.md` (the loop prompt, which finds the next milestone from GitHub and fixed esp-ship run directories, so a cut iteration resumes). The milestone plans hold no loop or git instructions: the runner owns the flow (the orchestrator, or the loop prompt). Every plan passes `plan.mjs import` before the skill ends
- **Review**: one reviewer subagent on the session model reads the documents as an iteration would and reports inconsistencies, gaps, wrong premises, sizing and loop risks; the A-Fix findings are applied and the others asked (`--skip-review` skips it)

- **Parallel work**: the index can carry an optional `## Parallel Work` section: a `**Mode**` line (`auto` or `sequential`), then one list item per group of milestones with its exclusive resources (`- 03: gpu`, `- 05, 06: shared database, port 5173`). Milestones overlap only when none depends on the other, their `**Files**` lists are disjoint and present, and they share no resource. The section holds what is true of the work, never how many children run: that stays in the configuration. A sequential epic is as valid as a parallel one
- **Two levels, two maps**: the skill looks for parallel work between milestones (`esp-orchestrate` ships up to `orchestrate.max_parallel` at once) and between the tasks of one milestone (`esp-ship` builds up to `ship.max_parallel` at once), and keeps a sequence when it is simpler. Each level gets a generated Mermaid graph of its dependencies: `### Milestone Map` in the index (`orchestrate.mjs map --epic <index> --write`) and `### Task Map` in each plan (`plan.mjs map <file> --write`)
- **Several repositories**: the optional `## Repositories` section lists the milestones of other repositories (``- `acme/kitchen-lib`: 01, 02``). The index and the plans stay in one repository, and only the orchestrator runs such an epic (see [Releasing a Library](#releasing-a-library))
- **Validation**: before it ends, the skill reads the index with `orchestrate.mjs intake --epic` and `pool --epic`, so an index the orchestrator cannot read is not delivered, and reports the parallel limit, the worker count and the milestones that cannot overlap, each with its reason
- **Epic lock**: only one runner works an epic at a time. `esp-orchestrate` takes an epic lock under `runs.root`, and the loop prompt starts each iteration with `orchestrate.mjs lock --epic <index>`: the command prints JSON and exits 1 while a live orchestrator holds the epic (also when the session list cannot be read). The loop goes on only when the check says the lock is free, and ends when it is held or could not be checked. The check runs only at the start of an iteration, so stop a running loop, at once or when its iteration ends, before starting the orchestrator. A prompt written before the check never runs it: write it again with `esp-epic` to keep using the loop

The terms: an epic is the folder, a milestone is one plan and one pull request (one esp-ship run, one loop iteration), and a task is one commit built by one esp-ship builder. The prompt, the fallback runner, is written for agentic-forge's `ralph-loop` (`af run ralph-loop`, the command in its header): each iteration is a top-level `claude -p` session, so esp-ship spawns its builders and verifiers in fresh contexts. The esp-ralph skill is not a runner for an epic, since its iterations cannot spawn subagents.

### Codex

Claude can hand a declared task or a review to the Codex CLI and read the result back. Codex is a one-shot delegate: it gets the task once, is never steered mid-run, and bills the ChatGPT/Codex plan, not the Claude plan. It needs Codex CLI 0.128.0 or later, logged in.

- **`esp-codex` skill**: from a session or a subagent, run a task (`/esp-skills:esp-codex <task>`) or a read-only review (`--review [target]`), and report Codex's answer
- **`esp-codex` agent**: the relay for workflows, `agent(prompt, { agentType: 'esp-skills:esp-codex', schema })`. It runs `codex.mjs` on Haiku and returns the result; it never does the task itself
- **Review second opinion**: `esp-review --second-opinion codex` (or `review.second_opinion: codex`) runs a Codex review of the same target first. The reviewer verifies its findings like its own, merges duplicates by file and start line, and tags the rest `Source: codex`. A Codex failure degrades to a Claude-only review, logged as a decision
- **Sandbox**: `read-only` by default, `workspace-write` on request (changes are left uncommitted). `codex exec` never asks for approval, and `codex.mjs` sets `approval_policy="never"`, so a command outside the sandbox fails instead of waiting
- **Waiting**: a run up to 9 minutes runs in one Bash call; a longer one is detached and waited on with `codex.mjs wait` calls of at most 9 minutes

`scripts/codex.mjs` prints its result as JSON (`status`, `summary`, `out`, `usage`, `failure` and `fix` on failure). Run `doctor` first: it checks the install, the version, the login and a one-word smoke prompt, and reports a model or login failure in one line with the fix to try:

```bash
node scripts/codex.mjs doctor
node scripts/codex.mjs run --prompt @task.md --sandbox read-only --timeout-minutes 20
node scripts/codex.mjs run --prompt @task.md --detach
node scripts/codex.mjs wait --status-path <out>.status.json --max-minutes 9
node scripts/codex.mjs review main --cwd .
```

### Unattended Runs

A permission prompt stalls a loop nobody is watching. Allow these rules (in `.claude/settings.json` or `~/.claude/settings.json`) before a long run, plus the repository's own gate commands (`Bash(pnpm test *)`, `Bash(pnpm check)`, ...):

```json
{
  "permissions": {
    "allow": [
      "Workflow(esp-skills:esp-ralph-loop)",
      "Bash(node *esp-skills*)",
      "Bash(git *)",
      "Bash(gh *)"
    ]
  }
}
```

Every Codex call goes through `codex.mjs`, which `Bash(node *esp-skills*)` covers: leave `codex` itself out of the allow list, so no agent can start it outside the sandbox. `Bash(git *)` and `Bash(gh *)` also allow force-pushes and pull request merges, which the iterations are told never to do; narrow them to the subcommands your loop needs (`Bash(git commit *)`, `Bash(gh pr create *)`, ...) for a hard guarantee.

In Codex, an approval prompt stalls a run the same way. Set the approval and sandbox policy in `.codex/config.toml` (in a trusted project) or `~/.codex/config.toml`:

```toml
approval_policy = "never"
sandbox_mode = "workspace-write"

[sandbox_workspace_write]
network_access = true
writable_roots = ["/home/<you>/.esp-skills"]
```

`approval_policy = "never"` fails a command the sandbox blocks instead of asking. `workspace-write` limits writes to the repository: `network_access = true` lets `git push` and `gh` reach GitHub, and `writable_roots` adds `~/.esp-skills`, written as an absolute path, since the runs and worktrees directories inside it depend on the repository (this also makes `config.json` writable). They sit outside the workspace, and esp-ship puts a dirty-tree or `--worktree` task, and parallel milestones, in worktrees there. A `runs.root` or `worktrees.root` outside it needs its own entry. The repository's own gate commands need nothing more inside the sandbox, but a gate that writes outside the repository or downloads packages needs its path in `writable_roots` or the network setting above.

The `workspace-write` sandbox may keep the top-level `.git` of a writable root read-only, so `git commit` and `git push` in an esp-ship run may fail under these settings. If they do, set `sandbox_mode = "danger-full-access"` or use an `approval_policy` that asks, and approve those commands one by one. This is not yet confirmed against a Codex run.

### Shared References

Workflow skills and agents share these references at the plugin root. A skill names them, and the shared scripts, with paths relative to its own directory (`../../../references/decision-policy.md`) and resolves them to absolute paths before running a command. An agent has no skill directory: its caller passes the plugin root, and the agent names plugin files as `<plugin-root>/...`:

- `references/decision-policy.md`: classes A-Fix, B-Decide, B-Scope, Reject and Halt, interactive and autonomous behavior, questions from headless sessions and subagents, `ship.halt_on` stop conditions, risk levels and decision logging
- `references/summary-template.md`: frontmatter and sections of a run `summary.md`
- `references/plan-format.md`: plan format 1, the milestone block, parsed JSON, amendments and plan-lint
- `references/model-selection.md`: roles and the model and effort precedence
- `references/requirement-docs.md`: the PRD, design and questions documents of one request: the folder, the IDs, the decision entries and the questions document
- `references/question-rounds.md`: how a planning skill asks, leaves a question open and records the answers
- `references/loop-plan.md`: the loop plan structure (an index and one document per pull request), its checks and how to adapt a plan, with an example index and milestone document under `references/examples/`

## Complete Examples

Arguments follow CLI conventions: every discrete value is a named option with a short and a long name (`-t|--type <type>`, also `--type=<value>`), flags are switches (`-D|--draft`), and only trailing free text (`[context]`, `<question>`) is positional. Repeatable options (`-r|--reviewers <name>...`) take the option several times (`-r claude -r codex`) or a comma-separated value (`-r claude,codex`). Quote a value that contains spaces.

### /esp-skills:esp-branch

**Arguments:**

- `[-s|--slug <slug>]` - Short kebab-case description (defaults to one derived from the task)
- `[-t|--type <type>]` - Branch type: feature (default: `branch.default_category`), fix, chore, doc, poc, refactor
- `[-g|--issue <id>]` - GitHub issue number
- `[-b|--base <branch>]` - Base branch to create from (defaults to current location)

**Examples:**

```bash
# Simple branch (defaults to feature/add-dark-mode)
/esp-skills:esp-branch --slug add-dark-mode

# With a type
/esp-skills:esp-branch --slug login-timeout --type fix

# With issue reference
/esp-skills:esp-branch --slug add-oauth --type feature --issue 123

# Branch from a specific base branch, with short names
/esp-skills:esp-branch -s add-oauth -t feature -g 123 -b develop
```

### /esp-skills:esp-commit

**Arguments:**

- `[-m|--message <title>]` - Override commit title (auto-generated if not provided)

**Examples:**

```bash
# Auto-generate commit message from changes
/esp-skills:esp-commit

# With custom message
/esp-skills:esp-commit --message "Fix login timeout on Safari"
/esp-skills:esp-commit -m "Fix login timeout on Safari"
```

### /esp-skills:esp-pr

**Arguments:**

- `[-D|--draft]` - Create the PR as a draft
- `[-b|--base <branch>]` - Target branch for the PR (defaults to `pr.base`, or the repository default branch)
- `[-t|--title <title>]` - Title of the PR, used as given (defaults to the title of the run, or one written from the diff)
- `[-d|--run-dir <path>]` - Run directory: the body is its `pr-body.md`, written from the run when missing (`pr.body_from_run`) and the PR URL is recorded

**Examples:**

```bash
# Create PR to default branch (an open PR on the branch gets its title and body updated instead)
/esp-skills:esp-pr

# Create PR to specific branch
/esp-skills:esp-pr --base develop

# Create draft PR to a specific branch, with short names
/esp-skills:esp-pr -D -b develop

# Build the body from a run's plan, decisions and review resolution
/esp-skills:esp-pr --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
```

### /esp-skills:esp-config

**Arguments:**

- `<action>` - `init`, `show`, `get`, `set`, `unset`, `validate`, or `sources` (required, leading positional)
- `[-P|--project]` - Target `<repo>/.esp-skills/config.json` instead of the user file
- `[-f|--force]` - Overwrite an existing file on `init`
- `[-k|--key <key>]` - Section or dotted key for `get`, `set`, `unset`
- `[-F|--file <path>]` - File to validate with `validate` (default: every layer and the merged result)
- `[-d|--run-dir <path>]` - For `show`, `get`, `sources`, `validate`: read the frozen config snapshot of that run in place of the user and project layers
- `[value]` - Value for `set` (trailing free text), parsed as JSON when valid, otherwise a string

**Examples:**

```bash
# Create ~/.esp-skills/config.json
/esp-skills:esp-config init

# Create a project config in the current repository, overwriting an existing one
/esp-skills:esp-config init --project --force

# Show the merged config, or one section or key
/esp-skills:esp-config show
/esp-skills:esp-config get --key pr
/esp-skills:esp-config get --key defaults.models.reviewer

# Change a value for every repository, or only this one
/esp-skills:esp-config set --key pr.draft true
/esp-skills:esp-config set -P -k pr.base develop
/esp-skills:esp-config set --key merge.preference '["squash","merge"]'

# Remove a key, validate all layers or one file, list layers
/esp-skills:esp-config unset --key pr.draft
/esp-skills:esp-config validate
/esp-skills:esp-config validate --file ./candidate-config.json
/esp-skills:esp-config sources

# Show the config an esp-ship run is frozen with
/esp-skills:esp-config get --key merge --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
```

### /esp-skills:esp-fix-review

**Arguments:**

- `[-l|--internal]` - Fix the findings of an `esp-review` run (`review-<N>.json`) instead of PR comments, without pushing
- `[-w|--wait]` - Before round 1, wait until every reviewer has reviewed the head commit and no CI check is pending
- `[-t|--timeout <minutes>]` - Time limit of each wait (default: `fix-review.wait.timeout_minutes`)
- `[-m|--max-rounds <n>]` - Maximum fix rounds across invocations, waiting for the re-review between rounds (default: one round, then stop without waiting)
- `[-r|--reviewers <name>...]` - Only handle, and wait for, these reviewers (names from `fix-review.wait.reviewers`, or logins; default: `fix-review.wait.default_reviewers`)
- `[-i|--interactive <mode>]` - `off`, `plan` or `all` (`all` asks about B-Decide and B-Scope items and shows a recap before pushing)
- `[-p|--pr <pr>]` - Pull request number, `#<n>` or URL (default: the PR of the current branch)
- `[-e|--findings <path>]` - With `--internal`, the findings file to apply (default: the latest `review-<N>.json` of the run)
- `[-d|--run-dir <path>]` - Keep the state in the run, log every resolution, record step `fix-review`

**Examples:**

```bash
# Fix the comments and CI failures on the PR of the current branch in one round, push, and stop
/esp-skills:esp-fix-review

# Handle only Codex's comments on PR 42, over up to 2 rounds with a re-review wait between them
/esp-skills:esp-fix-review --max-rounds 2 --reviewers codex --pr 42
/esp-skills:esp-fix-review -m 2 -r codex -p 42

# Wait for Codex and Claude to review the head commit and for the CI checks, at most 10 minutes, then fix
/esp-skills:esp-fix-review --wait --timeout 10 --reviewers codex --reviewers claude --pr 42
/esp-skills:esp-fix-review -w -t 10 -r codex,claude -p 42

# Settle B-Decide and B-Scope comments with the user
/esp-skills:esp-fix-review --interactive all --pr https://github.com/o/r/pull/42

# Apply the latest esp-review findings of a run, or a given findings file
/esp-skills:esp-fix-review --internal --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login
/esp-skills:esp-fix-review --internal --findings /tmp/esp-review-x1/review-1.json
```

### /esp-skills:esp-merge

**Arguments:**

- `[-n|--dry-run]` - Check the conditions and resolve the method without rebasing or merging
- `[-m|--method <method>]` - `repo`, `squash`, `rebase` or `merge`; errors when the repository does not allow it (default: `merge.method`)
- `[-c|--checks <mode>]` - `required`, or `none-expected` for a PR that runs no checks: no grace period while checks register, existing checks still block (default: `required`)
- `[-i|--interactive <mode>]` - `off`, `plan` or `all`; `all` asks before merging (default: `defaults.interactive`)
- `[-p|--pr <pr>]` - Pull request number, `#<n>` or URL (default: the PR of the current branch)
- `[-d|--run-dir <path>]` - Read halt signals from a run directory, log the decision, record step `merge`

**Examples:**

```bash
# Merge the PR of the current branch when it is ready
/esp-skills:esp-merge

# See what would happen on PR 42, without merging
/esp-skills:esp-merge --dry-run --pr 42
/esp-skills:esp-merge -n -p 42

# Force a rebase merge, and confirm before merging
/esp-skills:esp-merge --method rebase --interactive all --pr https://github.com/o/r/pull/42

# Merge as a workflow step: halts in the run block the merge
/esp-skills:esp-merge --pr 42 --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login

# Merge a PR that runs no checks, without waiting for checks to register
/esp-skills:esp-merge --checks none-expected --pr 42
/esp-skills:esp-merge -c none-expected -p 42
```

### /esp-skills:esp-review

**Arguments:**

- `[-a|--focus <area>]` - Comma-separated dimensions to review (`security,tests`), or a concern to weigh more heavily
- `[-p|--plan <path>]` - Plan the diff implements, for `plan-conformance` (default with `--run-dir`: the run's latest plan)
- `[-t|--target <target>]` - What to review. Omit for local changes (or the branch against the default branch when the tree is clean). Accepts `staged`, `unstaged`, a ref (`main`, `origin/main`), a range (`main..HEAD`), or a PR (`"PR 123"`, `#123`, a PR URL)
- `[-i|--interactive <mode>]` - `off`, `plan` or `all`; `all` settles B-Decide and B-Scope findings with you (default: `defaults.interactive`)
- `[-s|--second-opinion <tool>]` - `none` or `codex`; `codex` adds a read-only Codex review whose findings the reviewer verifies with its own (default: `review.second_opinion`)
- `[-d|--run-dir <path>]` - Save `review-<N>.diff`, `.md` and `.json` in a run and record step `review-<N>` (default: a temporary directory, no run)

**Examples:**

```bash
# Review all local changes (staged, unstaged and untracked, or the branch if clean)
/esp-skills:esp-review

# Review only staged changes, e.g. as a pre-commit sanity check
/esp-skills:esp-review --target staged

# Review the current branch against main, or an explicit range
/esp-skills:esp-review --target main
/esp-skills:esp-review -t origin/main..HEAD

# Review a GitHub pull request (requires gh to be authenticated)
/esp-skills:esp-review --target "PR 123"
/esp-skills:esp-review --target #123

# Review only security and tests, or weigh a concern more heavily
/esp-skills:esp-review --focus security,tests --target main
/esp-skills:esp-review --focus "token refresh" --target "PR 123"

# Check the build of a run against its plan, saving the review in the run
/esp-skills:esp-review --target main --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login

# Settle B-Decide and B-Scope findings interactively
/esp-skills:esp-review --interactive all

# Add a Codex second opinion, verified with the Claude findings
/esp-skills:esp-review --second-opinion codex --target "PR 123"
```

### /esp-skills:esp-codex

**Arguments:**

- `[-R|--review]` - Run a read-only Codex review instead of a task; `[task]` is then the target: empty for local changes, a ref, a range, `#<n>` or a PR URL
- `[-s|--sandbox <mode>]` - `read-only` or `workspace-write` (default: `codex.sandbox`); ignored with `--review`
- `[-a|--model <model>]` - Codex model (default: `codex.model`, `null` uses the Codex config)
- `[-t|--timeout <minutes>]` - Minutes before the Codex process tree is killed (default: `codex.timeout_minutes`)
- `[-S|--schema <file>]` - JSON Schema for Codex's final answer; not used with `--review`
- `[-d|--run-dir <path>]` - Run directory of a parent skill: log one decision and one notes line, keep the answer under `<run-dir>/codex/`
- `[task]` - The task for Codex in full, or the review target with `--review`

**Examples:**

```bash
# Ask Codex a read-only question about the code
/esp-skills:esp-codex List the public functions of scripts/lib/codex.mjs and what each returns

# Let Codex write files, with a longer timeout (waits past 10 minutes in 9-minute calls)
/esp-skills:esp-codex --sandbox workspace-write --timeout 45 Add unit tests for the CSV escaping in src/export.ts

# A Codex review of the local changes, or of a pull request
/esp-skills:esp-codex --review
/esp-skills:esp-codex -R "#123"

# A structured answer with a given model
/esp-skills:esp-codex --model gpt-5-codex --schema answer.schema.json Rate each module in src/ by test coverage

# Check the Codex install, version, login and model
node scripts/codex.mjs doctor
```

### /esp-skills:esp-plan

**Arguments:**

- `[-a|--amend]` - Amend the latest plan in `--run-dir`; `[context]` is the amendment (text or file)
- `[-I|--import <path>]` - Convert a task list or a design document into a plan with no codebase exploration: one milestone per unchecked package
- `[-t|--type <type>]` - `feature`, `bug`, `chore` or `auto` (default: `plan.default_type`)
- `[-i|--interactive <mode>]` - `off`, `plan` or `all` (default: `defaults.interactive`)
- `[-d|--run-dir <path>]` - Use an existing run directory (default: a new run under `runs.root`)
- `[context]` - Task description, issue URL or document path

**Examples:**

```bash
# Plan a feature with context
/esp-skills:esp-plan --type feature Add user authentication with OAuth for Google and GitHub

# Plan a bug fix from an issue
/esp-skills:esp-plan --type bug https://github.com/acme/web/issues/42

# Plan a chore, with short names
/esp-skills:esp-plan -t chore Update all npm dependencies to latest versions

# Auto-detect type, and approve the plan before it is final
/esp-skills:esp-plan --interactive plan Fix the login timeout issue

# Import the unchecked packages of a task list as milestones
/esp-skills:esp-plan --import docs/backlog.md

# Amend the remaining milestones of an existing plan
/esp-skills:esp-plan --amend --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login Also support GitHub OAuth
```

### /esp-skills:esp-ship

**Arguments:**

- `[-u|--resume]` - Continue the run in `--run-dir` from `ship.json`, retrying the step that stopped or halted it with a fresh wall-time budget
- `[-w|--worktree]` - Work in a task worktree under `worktrees.root` (default: `ship.worktree`)
- `[-b|--branch <name>]` - Work on this branch: checked out, tracked from `origin`, or created from `origin/<base>` (default: the current feature branch, else a new branch)
- `[-P|--no-pr]` - Stop after the last commit and the internal review: no push, no PR
- `[-M|--no-merge]` - Stop after the PR review fixes, with the PR open
- `[-D|--draft]` - Open the PR as a draft and stop before the merge with `awaiting-human` (default: `pr.draft`)
- `[-l|--parallel]` - Build milestones with disjoint files in parallel worktrees (default: `ship.parallel`)
- `[-t|--track <track>]` - `inline` or `orchestrated`, instead of the triage choice
- `[-L|--plan-mode <mode>]` - `auto`, `skip` (no planning model) or `always` (default: `ship.plan_mode`)
- `[-R|--review <mode>]` - `auto`, `internal`, `pr`, `both` or `none` (default: `ship.review_mode`)
- `[-a|--model <model>]` - Builder model for every milestone: a tier (`trivial`, `low`, `medium`, `high`), an alias (`opus`, `sonnet`, `haiku`, `fable`) or a harness model name
- `[-m|--max-rounds <n>]` - PR fix rounds (default: `fix-review.max_rounds`)
- `[-r|--reviewers <name>...]` - Reviewers to wait for and fix (default: `fix-review.wait.default_reviewers`)
- `[-i|--interactive <mode>]` - `off`, `plan` (approve the plan or the inline approach) or `all` (also review findings, PR rounds and merge) (default: `defaults.interactive`)
- `[-d|--run-dir <path>]` - Run directory to use or to resume (default: a new run under `runs.root`)
- `[-p|--pr <url>]` - Adopt an open PR: no triage, its head branch, then the review wait, the fix rounds and the merge
- `[-g|--merge-policy <policy>]` - `auto` (`esp-merge` merges), `human` (wait for a person to merge, up to `merge.human_wait_minutes`) or `none` (no merge) (default: `ship.merge_policy`)
- `[-c|--checks <mode>]` - `required`, or `none-expected` for a PR that runs no checks: no checks grace period in the wait and the merge (default: `required`)
- `[-T|--parent-run <path>]` - Link the run to a parent run and freeze the config from the parent snapshot, with the project config over it
- `[-C|--project-dir <path>]` - Repository to ship in (default: the git root of the current directory)
- `[context]` - The task: a description, an issue URL or `#<number>`, or a path to a plan, a task list or a design document

**Examples:**

```bash
# A small prompt: the inline track, one commit, PR, bot review fixes and merge
/esp-skills:esp-ship Add a JSON output option to the status command

# A feature from an issue: triage picks the track; approve the plan first, in a separate worktree
/esp-skills:esp-ship --worktree --interactive plan https://github.com/o/r/issues/31

# A plan from esp-plan, with sonnet as the builder and milestones built in parallel
/esp-skills:esp-ship --model sonnet --parallel ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md

# A task list: import the unchecked packages, stop before the PR
/esp-skills:esp-ship --no-pr docs/backlog.md
/esp-skills:esp-ship -P docs/backlog.md

# Ship fast: no planning model, bot review only
/esp-skills:esp-ship --plan-mode skip --review pr Rename the config loader to settings
/esp-skills:esp-ship -L skip -R pr Rename the config loader to settings

# Force milestones for a small prompt, with both reviews
/esp-skills:esp-ship --track orchestrated --plan-mode always --review both Add rate limiting to the login route

# Continue on an existing branch, stop with the PR open, waiting for Codex, two fix rounds
/esp-skills:esp-ship --branch feature/session-store --no-merge --reviewers codex --max-rounds 2 Add a session store
/esp-skills:esp-ship -b feature/session-store -M -r codex -m 2 Add a session store

# Open the PR as a draft: fix the bot reviews, then stop before the merge
/esp-skills:esp-ship --draft Add a JSON output option to the status command
/esp-skills:esp-ship -D Add a JSON output option to the status command

# Ship the plan of a run started by esp-plan
/esp-skills:esp-ship --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login

# Continue an interrupted run
/esp-skills:esp-ship --resume --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login

# Adopt an open PR: wait for the reviews, fix them, then let a person merge it
/esp-skills:esp-ship --pr https://github.com/o/r/pull/42 --merge-policy human
/esp-skills:esp-ship -p https://github.com/o/r/pull/42 -g human

# A PR that runs no checks, left open for a person to merge
/esp-skills:esp-ship --checks none-expected --merge-policy none Update the release notes
/esp-skills:esp-ship -c none-expected -g none Update the release notes

# One unit of a larger change, in a sibling repository, under a parent run
/esp-skills:esp-ship --parent-run ~/.esp-skills/my-app/runs/2026-11-10-orchestrate-auth --project-dir ../api Add the token endpoint
/esp-skills:esp-ship -T ~/.esp-skills/my-app/runs/2026-11-10-orchestrate-auth -C ../api Add the token endpoint

```

### /esp-skills:esp-orchestrate

**Arguments:**

- `[-u|--resume]` - Continue a run from its files: the run in `--run-dir`, else the latest esp-orchestrate run still `running`. A unit whose child is alive keeps it; the others start again where their files say they stopped
- `[-c|--check]` - Only look whether the orchestrator of each running run still works, and push an alert for one that stalled; starts nothing
- `[-d|--run-dir <path>]` - Run directory to create or to resume (default: a new run under `runs.root`)
- `[-a|--autonomy <level>]` - `ask-all`, `ask-important` (the kinds in `orchestrate.ask_on` go to the owner, with the default applied meanwhile) or `full-auto` (default: `orchestrate.autonomy`)
- `[-l|--max-parallel <n>]` - Children running at once, `1` to `4` (default: `orchestrate.max_parallel`)
- `[-L|--launcher <launcher>]` - `background` (background sessions), `desktop` (a pool of Desktop workers) or `auto` (default: `orchestrate.launcher`)
- `[-O|--only <range>]` - The milestones of an epic this run takes, as IDs and ranges in checklist order, comma-separated (`03-05`, `M2-M4,M7`); the others never start. Kept for the epic a request leads to, dropped with a warning when the request ends as one pull request
- `[request]` - What to take to merged code: an epic index, a document or task list, a prompt, a GitHub issue or pull request URL (required unless resuming)

**Examples:**

```bash
# Ship an epic: one child session per milestone, questions sent to the phone
/esp-skills:esp-orchestrate docs/epics/bakery/index.md

# Only milestones 03 to 05, nothing asked, every decision logged
/esp-skills:esp-orchestrate --only 03-05 --autonomy full-auto docs/epics/bakery/index.md
/esp-skills:esp-orchestrate -O 03-05 -a full-auto docs/epics/bakery/index.md

# A request too large for one PR: planned as an epic by a child, then shipped, 2 children at a time
/esp-skills:esp-orchestrate --max-parallel 2 Move the auth client to the shared SDK in acme/api and acme/web
/esp-skills:esp-orchestrate -l 2 Move the auth client to the shared SDK in acme/api and acme/web

# Take an open pull request to merged in background sessions, every decision sent to the owner
/esp-skills:esp-orchestrate --launcher background --autonomy ask-all https://github.com/acme/app/pull/77
/esp-skills:esp-orchestrate -L background -a ask-all https://github.com/acme/app/pull/77

# Continue an interrupted run
/esp-skills:esp-orchestrate --resume --run-dir ~/.esp-skills/bakery/runs/2026-12-21-bakery-storefront
/esp-skills:esp-orchestrate -u -d ~/.esp-skills/bakery/runs/2026-12-21-bakery-storefront

# Alert when an orchestrator stopped, from a scheduled task
/esp-skills:esp-orchestrate --check
/esp-skills:esp-orchestrate -c
```

### /esp-skills:esp-prd

**Arguments:**

- `[-s|--skip-review]` - Skip the reviewer subagent and its question rounds
- `[-e|--edit <path>]` - An existing PRD (or its folder) to refine: the context is the change, or empty to work through its open questions
- `[-t|--type <type>]` - `bug`, `chore`, `story`, `epic` or `product` (default: inferred, confirmed first)
- `[-c|--code <path>...]` - A repository checkout to explore, repeatable (default: the current repository and the ones the request names)
- `[-o|--output <dir>]` - Folder of a new PRD (default: a dated folder beside the repository's task folders, confirmed first)
- `[context]` - The request: free text, document paths, an issue, a URL, or a mix

**Examples:**

```bash
# Define a story from a prompt, with question rounds and a review
/esp-skills:esp-prd Let users save a search and get notified of new results

# A bug, sized up front, without the review step
/esp-skills:esp-prd --type bug --skip-review The invoice total ignores the discount when the cart has a gift card
/esp-skills:esp-prd -t bug -s The invoice total ignores the discount when the cart has a gift card

# A product across two repositories, from meeting notes, into a given folder
/esp-skills:esp-prd --type product --code ../api --code ../web --output docs/tasks/2026-12-08_marketplace notes/marketplace-kickoff.md
/esp-skills:esp-prd -t product -c ../api -c ../web -o docs/tasks/2026-12-08_marketplace notes/marketplace-kickoff.md

# Work through the open questions of an existing PRD
/esp-skills:esp-prd --edit docs/tasks/2026-12-08_saved-searches/prd-saved-searches.md

# Refine a PRD with a stakeholder's feedback
/esp-skills:esp-prd -e docs/tasks/2026-12-08_saved-searches Support has asked for a daily digest instead of one email per result

# Ship a story PRD
/esp-skills:esp-ship docs/tasks/2026-12-08_saved-searches/prd-saved-searches.md
```

### /esp-skills:esp-epic

**Arguments:**

- `[-s|--skip-review]` - Skip the reviewer subagent and its question rounds
- `[-D|--design-only]` - Write and review the design and its questions document, then stop before the plan
- `[-e|--epic <path>]` - An existing epic index to update or realign; done milestones stay unchanged
- `[-o|--output <dir>]` - Folder of a new epic (default: the folder of the PRD or design, else a dated folder beside the repository's task folders, confirmed first; ignored with `--epic`)
- `[context]` - The request: a PRD, a design, free text, document paths, an issue, or a mix (required unless `--epic`)

**Examples:**

```bash
# Design and plan an epic from a PRD, in the PRD's folder
/esp-skills:esp-epic docs/tasks/2026-12-08_marketplace/prd-marketplace.md

# Write the design only, for a review before planning, then plan from the approved design
/esp-skills:esp-epic --design-only docs/tasks/2026-12-08_marketplace/prd-marketplace.md
/esp-skills:esp-epic -D docs/tasks/2026-12-08_marketplace/prd-marketplace.md
/esp-skills:esp-epic docs/tasks/2026-12-08_marketplace/design-marketplace.md

# Plan an epic from a review report, with question rounds and a review of the written plans
/esp-skills:esp-epic Close every finding of _docs/reviews/2026-12-06_validation.md, one PR per area

# Plan from a prompt into a given folder, without the review step
/esp-skills:esp-epic --skip-review --output docs/tasks/2026-12-06_sync Add offline editing and server sync to the todo app

# Plan an epic, then ship it with the orchestrator
/esp-skills:esp-epic Rework the importer into a plugin system, one PR per importer
/esp-skills:esp-orchestrate docs/tasks/2026-12-07_importer-plugins/00_importer-plugins.md

# The fallback: run its loop prompt with agentic-forge from the repository root (it checks the epic lock first)
af run ralph-loop --var "max_iterations=8" --var "completion_promise=COMPLETED" --var "task=Read docs/tasks/2026-12-07_importer-plugins/prompt-importer-plugins-loop.md (relative to the repository root) in full and follow it."

# Realign an existing epic with new decisions and add a milestone
/esp-skills:esp-epic --epic _docs/tasks/2026-12-03_phase-2/00_phase-2.md Move pets after items, and add a milestone for mounts
```

### /esp-skills:esp-ralph

**Arguments:**

- `[-y|--yes]` - Launch without the review step (always on in a headless session)
- `[-P|--prompt <file>]` - Launch this prompt file as it is: no detection, no building, no review
- `[-m|--max-iterations <n>]` - Most iterations of this launch (default: `ralph.max_iterations`, `25`)
- `[-a|--model <model>]` - Model of every iteration: an alias (`opus`, `sonnet`, `haiku`, `fable`) or a tier (`trivial`, `low`, `medium`, `high`) that maps to one (default: the session model)
- `[-e|--effort <level>]` - Reasoning effort of every iteration: `low`, `medium`, `high`, `xhigh` or `max` (default: the agent's own)
- `[-d|--run-dir <path>]` - Reuse a run and its `prompt.md` and `notes.md`, to relaunch after a stop
- `[source]` - A document that tracks its own work (an improvement backlog, a findings document), an esp-plan plan, or a free-text task

**Examples:**

```bash
# An improvement backlog: one checklist item per iteration, finishing with the PR
# (the skill checks the document first and proposes the sections and fields it lacks)
/esp-skills:esp-ralph docs/tasks/improvements.md

# A plan: one milestone per iteration, finishing with the PR
/esp-skills:esp-ralph ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login/plan.md

# A findings document with one status line per item, at most 10 iterations on sonnet
/esp-skills:esp-ralph --max-iterations 10 --model sonnet docs/audit-findings.md

# A free-text task: the skill splits it into units and asks only for what it cannot infer
/esp-skills:esp-ralph Migrate every route in src/routes from callbacks to async/await

# Launch a hand-written prompt unchanged, without the review step
/esp-skills:esp-ralph --prompt prompts/ralph.md --yes

# Relaunch a stopped loop where it left off
/esp-skills:esp-ralph --run-dir ~/.esp-skills/my-app/runs/2026-11-16-csv-export

# While it runs, steer it with a plain message in the same session
Skip IMP-014, it was fixed by hand
```

The `esp-ralph-loop` workflow can also run without the skill, for example from another workflow or a session that already has a prompt:

```text
Workflow(esp-skills:esp-ralph-loop, args: { task: "<run-dir>/prompt.md", run_dir: "<run-dir>", max_iterations: 5 })
```

### /esp-skills:esp-recap

**Arguments:**

- `[-k|--risks]` - Risk report: high-risk decisions, critical findings, halted and waiting runs
- `[-a|--all]` - No date filter (default: the last `recap.default_range_days` days)
- `[-s|--since <date>]`, `[-e|--until <date>]` - Date range, `YYYY-MM-DD`, on the run directory date
- `[-l|--last <span>]` - Shortcut for `--since`: `<N>d`, `<N>w` or `<N>h`
- `[-g|--repo <name>]` - Only runs of this repository
- `[-t|--status <status>...]` - Only runs with these statuses
- `[-x|--run-risk <level>]` - Only runs whose `max_risk` is at least `low`, `medium` or `high`
- `[context]` - Empty for a recap, a run ID or path for one run (`<parent-id>/<unit-id>` for one unit of a parent run), or a question for Q&A

**Examples:**

```bash
# Recap the runs of the last 7 days (recap.default_range_days)
/esp-skills:esp-recap

# Recap the merged and halted runs of one repository this month
/esp-skills:esp-recap --since 2026-11-01 --repo api --status merged,halted
/esp-skills:esp-recap -s 2026-11-01 -g api -t merged -t halted

# Recap one run
/esp-skills:esp-recap 2026-11-10-add-token-refresh

# Recap an esp-orchestrate run with its units, or one of its units
/esp-skills:esp-recap 2026-11-24-shared-presets
/esp-skills:esp-recap 2026-11-24-shared-presets/app-presets

# Risk report over every run
/esp-skills:esp-recap --risks --all

# Ask why a decision was made, with sources
/esp-skills:esp-recap Why do refresh tokens rotate on every use?
```

### /esp-skills:esp-retro

**Arguments:**

- `[-d|--run-dir <path>...]` - Run directories to review: their time window and project select the sessions
- `[-s|--since <date>]`, `[-e|--until <date>]` - Date range of the sessions (default without any scope: the last 7 days of the project)
- `[-S|--session <id>...]` - Claude Code main sessions to include
- `[-m|--match <text>]` - Only main sessions whose first prompt contains this text
- `[-F|--focus <area>]` - `budget`, `performance`, `issues` or `all` (default)
- `[-o|--output <path>]` - Report file (default: `<run-dir>/retro.md` for one run, else the reply only)
- `[context]` - What to look at, or a budget such as `250k/350k`

**Examples:**

```bash
# Retro of one esp-ship run
/esp-skills:esp-retro --run-dir ~/.esp-skills/my-app/runs/2026-11-10-add-oauth-login

# Context budget of every ralph iteration since a date
/esp-skills:esp-retro --since 2026-11-29 --match "Ralph Task" --focus budget

# Why was an iteration killed?
/esp-skills:esp-retro -S 3f238f47-0c1e-4d4b-9f5e-1a2b3c4d5e6f why did this session end?
```

### /esp-skills:esp-cleanup

**Arguments:**

- `[-n|--dry-run]` - Show what would be deleted, and delete nothing
- `[-s|--schedule]` - Register the cleanup as a scheduled job instead of running it
- `[context]` - With `--schedule`, when to run it (default: every day at 12:00)

**Examples:**

```bash
# See what a cleanup would delete
/esp-skills:esp-cleanup --dry-run

# Clean up now
/esp-skills:esp-cleanup

# Register the daily job, or pick its time
/esp-skills:esp-cleanup --schedule
/esp-skills:esp-cleanup -s every Monday at 9:00

# Change how long files are kept (0 keeps them forever)
/esp-skills:esp-config set --key runs.heavy_retention_days 7
/esp-skills:esp-config set --key runs.retention_days 180
```

### /esp-skills:esp-analyze

**Arguments:**

- `-t|--type <type>` - Analysis type: `bug`, `debt`, `doc`, `security`, or `style` (required)
- `[context]` - Focus areas or directories to analyze

**Examples:**

```bash
# Bug analysis
/esp-skills:esp-analyze --type bug
/esp-skills:esp-analyze --type bug Focus on error handling in API routes
/esp-skills:esp-analyze -t bug src/api/ src/services/

# Documentation analysis
/esp-skills:esp-analyze --type doc Check API documentation accuracy

# Technical debt analysis
/esp-skills:esp-analyze --type debt Focus on database access patterns

# Style analysis
/esp-skills:esp-analyze --type style Check naming conventions in React components

# Security analysis
/esp-skills:esp-analyze --type security Focus on authentication and session management
```

### /esp-skills:esp-qna

**Arguments:**

- `<question>` - The question to answer

**Examples:**

```bash
# Ask a technical question
/esp-skills:esp-qna What is the difference between let and const in JavaScript?

# Ask for best practices
/esp-skills:esp-qna What are the best practices for error handling in Node.js?
```

### /esp-skills:esp-rubberduck

**Arguments:**

- `[context]` - The idea, plan, code snippet, or issue to discuss (default: the topic of the conversation)

**Examples:**

```bash
# Clarify a plan
/esp-skills:esp-rubberduck I'm planning to extract the token validation logic into a separate middleware.

# Debug an issue
/esp-skills:esp-rubberduck My component is not re-rendering when the prop changes.

# Discuss a design decision
/esp-skills:esp-rubberduck Should we use Redux or Context API for state management in this project?
```

### /esp-skills:esp-markdown

This skill takes no arguments. It is automatically invoked when creating, editing, or reviewing markdown files.

```bash
# Review a markdown file for style issues
/esp-skills:esp-markdown
```

### /esp-skills:esp-create-skill

**Arguments:**

- `-s|--skill <name>` - Name for the new skill in kebab-case (e.g., `review-code`, `analyze-deps`) (required)
- `[context]` - Additional context about what the skill should do

**Examples:**

```bash
# Create a skill with just a name
/esp-skills:esp-create-skill --skill deploy-staging

# Create a skill with context, with the short name
/esp-skills:esp-create-skill -s review-pr A skill that reviews pull requests for code quality and security issues
```
