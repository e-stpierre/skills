# Review

The review step hands the written epic to one reviewer subagent with a fresh context window and the session model: it never saw the question rounds, so it reads the plans as the agent that ships one will.

## Brief

```markdown
You review an epic plan before an orchestrator (or, as the fallback, a ralph loop) ships it, one pull request per
milestone, through agents that know only these files. Repository: <repo-root>. Read only: change no file.

Files: <design path>, <questions document path>, <index path>, <every milestone plan path>, <loop prompt path>
PRD: <PRD path, or "none">
Request and sources: <the request, or the source document paths>
Structure: <plugin-root>/references/loop-plan.md, <plugin-root>/references/requirement-docs.md

Read every file in full, then the code each plan cites. Look for:

- Design: an architecture choice without its rationale or its rejected options, a decision that contradicts a PRD
  requirement or decision, a PRD requirement the design neither covers nor defers, a technical question of the
  questions document the design treats as settled, an answered question left in the questions document
- Inconsistencies: a decision the plans contradict, a plan citing a decision ID that does not exist, a dependency
  missing or circular, the checklist out of step with the documents, a branch name reused
- Parallel work: a milestone with a task that has no `**Files**` list, two milestones that share a file with neither
  a dependency nor a stated reason, a `## Parallel Work` section that is missing or names a milestone that does not
  exist, a port, GPU or database two independent milestones use that the section does not name. Inside a milestone, a
  task that uses the code of another one with no `**Depends**`, or a `**Depends**` that is only an order
- Forced parallel work: a split, a frozen interface or a dropped dependency that exists only to run things at the same
  time, where a sequence is simpler. Parallel work is found, never forced: propose no split only to gain it
- Several repositories (an index with a `## Repositories` section): a plan that changes files of a repository it is not
  listed under, a library milestone that breaks the version in use or has no changeset task, a milestone that uses a
  library change without `needs` on its milestone, a release or publish step written as a task
- Gaps: a requirement (`R<n>`) or finding of the sources no task covers, a task without a checkable acceptance
  criterion or a scoped validation command, a plan whose required reading misses what its tasks need
- Wrong premises: a plan that cites code that does not exist or already does what the task asks
- Sizing: a milestone too large for one esp-ship run (more tasks than the budget, several unrelated areas), or so
  small it should merge into its neighbor. A task whose builder is likely to compact twice: the target is 250k to
  300k tokens of context and one compaction is fine, so refuse only a very large task (it crosses the rules, the
  protocol, the server and the client, or it holds a search with no limit beside other work). Propose no finer split
- Searches: a task that finds its result by trying, with no most tries or no fallback, or with a reviewer's score as an
  acceptance criterion (that score is a step of the orchestrating session)
- Run risks: a validation command the build rules forbid, a step that needs the owner (a secret, a manual release,
  another repository) with no owner gate and no blocked path, ignored files the work needs in a worktree with no
  worktree setup, a prompt slot left unfilled
- Improvements: a clearer split or order

Report each finding on one line group: the file and section, the problem, the evidence, and the fix you propose,
classified A-Fix (the fix is clear and changes no decision), B-Decide (two reasonable fixes) or B-Scope (it
changes the scope, a decision, or the order). End with "Findings: <n>" and nothing after it.
```

With `--design-only`, the brief's `Files` line holds the design and the questions document, and its list keeps only the Design check: there is no plan or loop prompt to review.

## Acting on the Findings

- Check each finding against the files before acting: drop the ones the plans already answer
- Apply every A-Fix directly
- Ask the user about each B-Decide and B-Scope finding in question rounds (see Question Rounds in SKILL.md), with the reviewer's fix as the recommended option when it holds. Run by a `plan` child of an orchestrator run, ask nothing: send each one to the queue with the default you applied, as Question Rounds says
- Apply the answers, then run the validation of step 10 again
