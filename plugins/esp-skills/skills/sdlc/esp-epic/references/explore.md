# Explore

How esp-epic splits the context gathering into explorer subagents, and the brief each one gets.

## Focuses

Give each explorer one focus, so their reports do not overlap. Pick the focuses the request needs, usually three to six:

- **Area**: one per part of the codebase the epic changes (a package, an app, a module): its structure, its patterns, its tests, the code the request names, and what an epic milestone would touch there, with the exclusive resources its work or tests use (a fixed port, the GPU, a shared database)
- **Conventions and gates**: `AGENTS.md`, `CLAUDE.md`, the package scripts, CI, the esp-skills config (`.esp-skills/config.json`), the test guidance (what a task runs, what only CI or the owner runs), where task documents live and their shape (frontmatter, naming, an ask-human queue), and the earlier epic folders worth copying. Also whether the repository has a worktree setup (`.worktreeinclude`, `worktrees.setup` in `.esp-skills/config.json`), and which files and folders git ignores that the work needs (`.env`, large assets, installed packages)
- **Another repository** (when the epic changes one): the same facts for that repository, from its checkout, with how it versions and publishes its packages (changesets, the release workflow, the branch of its version pull request, whether its CI starts by itself)
- **Source documents**: a long source (a PRD, a review report, a design document, an analysis) read in full, every finding or requirement listed with its evidence (a PRD's requirements by their `R<n>` ID), so none is dropped from the plan. A PRD's Context section is already known: the explorers of the areas start from it
- **Epic state** (updating an epic): each milestone of the index, its branch, and its pull request (`gh pr list --head <branch> --state all`), what `origin/<base>` changed since the plan was written, and which tasks of a remaining plan no longer match the code
- **Web** (only when the epic depends on something outside the repository): library and tool versions, release notes, API facts, pricing and limits of the external services the design weighs, each with its source and the date checked

Size the epic before splitting: a small request may need one explorer, a large one six.

## Brief

Each explorer gets a self-contained prompt:

```markdown
You gather context for the technical design and plan of an epic: several pull requests, each shipped by an agent
that reads only its plan.
Repository: <repo-root>. Read only: change no file.

The request: <the request, or the source documents with their paths>
Your focus: <focus and what it covers>
Already known: <facts from the inputs, so you do not repeat them>

Report, in at most about 80 lines:

- Facts: what exists today, each with its file path (and line when it matters) or its source URL and the date
- Constraints: rules, gates, conventions and test limits a plan must respect
- Work: what the request needs in your focus, grouped into coherent units, with the files each unit touches and the
  exclusive resources it uses (a fixed port, the GPU, a shared database)
- Problems: conflicts between the request and the code, risks, and anything that looks wrong or already done
- Options: for each technical call in your focus (an architecture, a data model, a library or service), the options
  you see with their pros and cons, and the one you would pick
- Questions: what only the owner can decide, each with the options you see and the one you would pick
```
