# Gates

The gate commands (`test`, `lint`, `typecheck`, `build`) prove that a change works. Builders, verifiers and fixers run only the checks of their own scope. The full gates run once, in the main tree, before anything is pushed, unless `ship.gates_scope: ci` leaves them to CI (see CI Scope).

## Gate Commands

Resolve them once per run:

```bash
node "../../../../scripts/ship.mjs" milestone gates --run-dir <run-dir> --project-dir <repo-root>
```

It prints `{ gates, sources, fix, scope, commands, fallback, reason }`. Each gate comes from `ship.gates.<name>` (`source: config`). Without a configured command, it comes from the project files (`source: detected`): the `package.json` scripts with the package manager of the lockfile, `pyproject.toml`, `Cargo.toml`, `go.mod` or a `Makefile`. With neither, the gate has no command (`source: none`) and is skipped. With `--run-dir`, it reads the frozen config and the plan of the run. `scripts/gates.mjs resolve` takes the same options and prints the same result; the phase skills (esp-fix-review, esp-merge) use it, since they also run outside esp-ship.

`fix` is `ship.gates.fix`, or `null`: a command that rewrites what a formatter or a linter can fix (for example `npm run format && npm run lint -- --fix`). It is never detected. It runs right before the full gates, so a formatting miss costs one command instead of a fixer subagent. It is not a gate: its exit code decides nothing, the gates do.

## Scoped Checks

`ship.gates_scope` (`milestone`) picks what a builder, a verifier or a fixer runs. Ask `milestone gates` for the scope, and pass its `commands` to the subagent as its gate commands:

- **A milestone**: `--milestone <id>` returns the milestone's `#### Validation` commands (`validate-1`, `validate-2`, ...), plus the gates named in `ship.gates.always` (for example `typecheck`)
- **A fix round**: `--files <a,b>` (the files the fix touches) returns the validation commands of the milestones whose `Files` cover them, plus `ship.gates.always`
- **Fallback**: a milestone without validation commands, files that no milestone covers, or a run without a plan gets the full gates (`fallback: true` and the `reason`)
- **`ship.gates_scope: ci`**: see CI Scope
- **`ship.gates_scope: full`**, or `--scope full`: the full gates everywhere

## CI Scope

With `ship.gates_scope: ci`, CI is the full check and the computer runs as little as possible. The output of `milestone gates` and `gates.mjs resolve` has `scope: ci`:

- **A milestone**: `commands` is empty, and `skipped` lists the validation commands left to CI. The builder and the verifier run no build and no test: the verifier reads the commit and checks the acceptance criteria in the code. Say so in both spawn prompts (`Gates: none, CI is the full check`)
- **Heavy tests** (end-to-end, browser playtests, long simulations, database suites): they run only when the milestone works on them, or changes something important that only they cover. The plan names them with `(heavy)` after the command (see plan-format.md), and `commands` then holds them for the builder alone: give the verifier the builder's result, never the command. A heavy test nobody ran is not a failure
- **Before the pull request**: the `final-gates` phase runs `fix`, then at most one selected check (see Final Gates)
- **A fix round**: only the check that failed runs again, narrowed to what failed. A fix for a review comment runs none
- **After an update of the branch from its base**: no check, CI runs on the push. Record it as `skipped`
- **No CI**: a repository with no CI configuration, or a run started with `--checks none-expected`, keeps the `milestone` scope (`reason` says so)

A check that did not run is recorded as `skipped`, never as `pass`, and the pull request names it (see `### Checks` in pr-description.md). `--scope full` still returns the full gates when the user asks for them.

## Final Gates

The `final-gates` phase of the orchestrated track runs after `build` and before `review`, so the internal review and the push only see code that passes every gate. `ship.mjs next` returns `phase: final-gates` with `commands` (the full gates), `autofix`, `runs` and `fix_rounds`. This session runs it, in the main tree (`cwd`):

1. `phase final-gates --status started`.
2. When `autofix` is set (`ship.gates.fix`, not yet run since the last gate run), run `autofix.command`, whatever its exit code. When it changed tracked files (`git status --porcelain --untracked-files=no`), stage them with `git add -u` and commit them with the title `autofix.commit_title`. Then record it with `ship.mjs final-gates --fixed [--commit <sha>]`, so a resumed run does not repeat it.
3. Run every command of `commands`. With `select: 1` (`scope: ci`), there is none: pick at most one build or test of `candidates`, narrowed to the files that changed (for example the test files of the changed module, never a whole suite). Skip it when the same check passed since the last code change, or when you are confident in the change. Then record `pass` or `fail` for the one that ran and `skipped` for every other gate; with none run, `--result skipped --reason "<why>"`.
4. Record the run with `ship.mjs final-gates --result pass|fail|skipped --gates '{"test":"pass","lint":"fail","build":"skipped"}' [--reason "<gate>: <first error>"]` and act on `action`:
   - **`continue`**: every gate passes, or is left to CI. The phase is done; go on with `ship.mjs next`
   - **`fix`**: delegate to one builder subagent with a fresh context window, briefed with [esp-builder.md](../../../../agents/esp-builder.md) as the `fixer` role (`role`, `model` and `effort` from the output; without subagents, follow it in this session), with the plugin root (`<plugin-root>`, see Phase Subagents in SKILL.md), the failing gates and their output, step `final-gates-fix-<round>`, and the commit title `commit_title` from the output, per `commit.style` (`plain`: `Fix gate failures: <what changed>`, `conventional`: `fix(gates): <what changed>`). Then run `ship.mjs next`: it returns `final-gates` again, so the full gates run once more
     - In Claude Code, the fixer is the `esp-skills:esp-builder` agent type
   - **`halt`**: the gates still fail after the fixer round. Run `ship.mjs halt --key gates-exhausted --reason "<reason>"`
   - **`continue-failing`**: `gates-exhausted` is not in `ship.halt_on`. The phase is recorded `failed` with a decision, and the run goes on

## Who Runs What

This is the `milestone` scope; CI Scope lists what changes with `ci`.

- **Inline track**: this session runs the checks that cover the change while it implements, then `fix` when it is set and the full gates once, before the one commit (see inline.md)
- **Builders and verifiers**: the scoped checks of their milestone, never the full suite unless their gate commands are the full gates (see milestones.md)
- **After a parallel batch**: the combined checks of the integrated milestones (`milestone gates --files <a,b>`) run once in the main tree, then the full gates in `final-gates` (see milestones.md)
- **Review fixes** (internal and pull request rounds): the fixer runs the scoped checks of the files it touches (`gates.mjs resolve --run-dir <run-dir> --files <a,b>`, the same as `milestone gates --files`) while it fixes, then the full gates once before its commit (internal rounds, which come after `final-gates`) or before its push (pull request rounds)

Make a gate pass by fixing the code, with the gate command unchanged: never disable, skip or weaken a gate. Report a failure that is pre-existing and unrelated to the change as a blocker, and leave its cause untouched.
