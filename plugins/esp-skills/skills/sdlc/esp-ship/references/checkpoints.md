# Interactive Checkpoints

Only in `plan` or `all` mode (the skill resolves the mode to `off` in a non-interactive session or in a subagent). This session does the asking: it asks the user, with the session's question tool if it has one, otherwise in plain text, one question at a time with the recommended answer first. It logs each answer with `runs.mjs decision` (`source: operator`), and passes it to the next subagent in its prompt:

- **After the plan, or after the inline context phase** (`plan`, `all`): approve the plan (title, milestones, risks, open questions) or the approach and the files, or give feedback. Feedback runs the plan again with `--amend`
- **Before each internal fix** (`all`): the findings by class (`outputs.by_class` of the `review-<N>` step in `ship.json`, details in its `outputs.findings_path`). Fix as recommended, or choose for the B items
- **Before each pull request round** (`all`): the review items and failing checks of the round, classified per decision-policy.md and shown by class. Ask for each B-Decide item (its options, the recommended one first) and each B-Scope item (defer, fix now, reject), then pass the answers to the fixer (see Fix Rounds in [pr-tail.md](./pr-tail.md))
- **After each pull request round** (`all`): the round recap (fixed, rejected, deferred). Continue, or stop with the pull request open
- **Before the merge** (`all`): merge now, or stop with the pull request open
