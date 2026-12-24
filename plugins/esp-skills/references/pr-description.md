# Pull Request Description

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command.

How a session writes the pull request description of a run (`pr.body_from_run`). The session writes every word, for a reader who knows the project but did not follow the run. The scripts list the material and check the result: they never write the text.

## Writing Steps

1. **Read the material**: `node "../scripts/runs.mjs" pr-material --run-dir <run-dir>` prints the plan path, the milestones, the medium and high risk decisions with their `rationale` and `alternatives`, the follow-ups, each with a `key`, and `skipped_checks`, the gates that did not run locally. Read the plan (its overview, the milestone goals, `## Out of Scope`), and the commit messages with `git log origin/<base>..HEAD`.
2. **Reconcile it with the branch**: every entry was logged by one step, before the later commits. For each decision and follow-up you would list, check the later commits, and the code when they leave a doubt. Drop a follow-up the branch has since fixed and a decision it has since reversed. Merge entries about the same subject into one.
3. **Write `<run-dir>/pr-body.md`** per Format, in `defaults.language`.
4. **Write `<run-dir>/pr-coverage.json`**: which keys the description covers, and why the others are left out. A merged entry lists every key it covers. Every high-risk decision and every follow-up needs one of the two; a medium decision may be left out of the file.

   ```json
   {
     "listed": ["D020", "build-M4#1"],
     "omitted": {
       "D061": "Run bookkeeping: the halt was lifted",
       "build-M1#1": "Fixed by a later commit of this branch"
     }
   }
   ```

5. **Check**: `node "../scripts/runs.mjs" pr-check --run-dir <run-dir>`. Fix the text or the coverage file until it prints `valid: true`. Never add a key to `omitted` only to pass the check: the reason must hold.

## Updating

Before the merge, update the existing description instead of writing a new one. Run `pr-material` again: an entry with `handled: false` is new since the last edit, or was left out before. Read the commits added since then, correct what they made untrue, add what a reader needs, update the coverage file and run the check. Keep the rest of the text, the edits a person made on the pull request included: start from the body on GitHub (`gh pr view <url> --json body --jq .body`) when it differs from `<run-dir>/pr-body.md`.

## Format

`pr.body_sections` lists the sections to write and their order. Leave out a section with nothing to say. A section the repository asks for (for example a test plan in its pull request template) may be added.

```markdown
## Summary

<The problem, then what is different for the user now. 2 to 4 sentences>

## Changes

- **<Theme>**: <what changed and why, with the context to understand it. 1 to 3 sentences>

## Decisions

### Critical

**<The decision, as a plain statement>**

<The problem that forced a choice, in 1 or 2 sentences>

- **Chosen**: <the option, and why it won>
- **Rejected**: <an alternative, and why it lost>

### Major

<Same form as Critical>

### Medium

- **<The decision>**: <why, in one sentence>

## Follow-ups

### Bugs

- <What is wrong, when it happens, and its effect. Say when it was read from the code and not reproduced>
```

### Changes

- A high-level list for the whole pull request, usually 3 to 7 themes. Group the milestones and commits by what they change for a reader: it is not one line per milestone or commit, and it carries no commit hash
- A pull request with a single change needs no Changes section: the summary says it

### Decisions

List a decision only when the reader would want to know about it or could reasonably reverse it: it changes what users see, stored data, a public API, the scope, or how the system must be operated. The level is how much it matters to the reader, which is not the `risk` of the log entry:

- **`### Critical`**: changes data, security or a figure users rely on, is hard to reverse, or needs an action from the reader
- **`### Major`**: a visible behavior, a public API, an architecture choice or a scope cut the reader could have settled differently
- **`### Medium`**: a smaller product or design choice worth one line

Leave out everything below that, whatever its logged risk: there is no Low level. That covers run bookkeeping (gates, halts, budgets, retries, the split into milestones), code organization, the choice of an internal component or helper, and tuning values nobody will notice. Most pull requests list fewer than ten decisions, and many list none.

### Follow-ups

Group the open items under sub-headers, in this order, with no type prefix on the lines:

| Item type       | Sub-header           |
| --------------- | -------------------- |
| `bug`           | `### Bugs`           |
| `security`      | `### Security`       |
| `failing-check` | `### Failing checks` |
| `debt`          | `### Technical debt` |
| `test`          | `### Tests`          |
| `docs`          | `### Documentation`  |
| `follow-up`     | `### Follow-ups`     |
| `other`         | `### Other`          |

Deferred scope a reader would expect to find in this pull request goes under `### Follow-ups` too.

### Checks

When a check was skipped locally (`skipped_checks` of the material, or a heavy test of the plan that nobody ran), add one line at the end of the Summary that names what did not run and who runs it, for example `Not run locally: the build and the end-to-end tests. CI runs them.` For a heavy test that CI skips too, say that nothing ran it. Never describe a skipped check as passed.

### Style

- Write plain, complete sentences. Name a thing as the product or the code names it, and explain a name the reader may not know
- No run vocabulary: no decision or milestone IDs, classes, risk levels, rounds or gate names
- End with the attribution line unless `pr.attribution` is `false`:

  ```text
  🤖 Generated with [Claude Code](https://claude.com/claude-code)
  ```
