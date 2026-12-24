# Report

The final report of esp-ship, read in step 10 of the skill.

## Orchestrated Track

```markdown
### Ship: Add OAuth login (orchestrated)

- **Plan**: plan.md v1, 3 milestones (approved)
- **Branch**: feature/oauth-login from main
- **Build**: M1 1a2b3c4, M2 5d6e7f8 (2 attempts), M3 9a8b7c6 (gates: test pass, lint pass)
- **Internal review**: 2 rounds; 3 fixed, 1 rejected (D006); clean on round 2
- **PR**: https://github.com/o/r/pull/42; claude reviewed it; 1 round, 2 fixed
- **Merge**: squash (the only method the repository allows); remote branch deleted
- **Cleanup**: on main at 9b8e7d6; local branch and task worktree removed
- **Summary**: ~/.esp-skills/r/runs/2026-11-10-oauth-login/summary.md
```

```markdown
Status: done
Commit: 9b8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e
Summary: Merged "Add OAuth login" (3 of 3 milestones): https://github.com/o/r/pull/42 with squash.
```

## Inline Track

```markdown
### Ship: Add a --json flag to the status command (inline)

- **Branch**: feature/status-json from main
- **Commit**: 4f2a9c1 Add --json flag to the status command (gates: test pass, lint pass)
- **PR**: https://github.com/o/r/pull/43; claude reviewed 4f2a9c1; 2 fixed, 1 rejected (D004)
- **Merge**: squash; remote branch deleted
- **Cleanup**: on main at 2c3d4e5; local branch removed
- **Summary**: ~/.esp-skills/r/runs/2026-11-10-status-json/summary.md
```

## Runs That Need a Word More

For a `partial` or `failed` cleanup, name what stayed and why (`outputs.cleanup.steps`). For a pull request left open for a person to merge, say that `ship.mjs cleanup --run-dir <run-dir>`, or the esp-ship skill with `--resume`, tidies the checkout after the merge. For a track switch, name the trigger and the reason. For a halt or `awaiting-human`, name the phase, the blocker, the pull request (left open), and what would unblock it: the next step is to fix the cause, then run the esp-ship skill with `--resume --run-dir <run-dir>`.
