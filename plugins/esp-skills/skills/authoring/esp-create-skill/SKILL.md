---
name: esp-create-skill
description: Create a new skill from the action skill template. Use when asked to create or scaffold a skill.
argument-hint: "-s|--skill <name> [context]"
---

# Create Skill

## Overview

Create a new skill that runs in Claude Code and Codex: a `SKILL.md` with YAML frontmatter and the sections of the skill template, in its own directory, registered in the plugin. Use it to add a reusable, invocable workflow to a plugin.

## Arguments

### Definitions

- **`-s|--skill <name>`** (required): The name of the new skill in kebab-case (e.g., `esp-review-code`). Read it from `-s` or `--skill`.
- **`[context]`** (optional): What the skill should do: the trailing free text after the options.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the section structure, the directory structure, the size limit, the frontmatter fields (invocation controls included), the string substitutions and the portability rules, see [action-skill-template.md](references/action-skill-template.md): read it in full before writing SKILL.md

## Core Principles

- The template is the structure: its sections, in its order, with its exact names
- Write for every harness: the skill follows the template's PORTABILITY rules, and a Claude Code feature (substitutions, workflows, agent types) is an enhancement with a stated fallback
- Use US English spelling. Code files are ASCII only; markdown files may add minimal functional emojis
- The description decides invocation: a user-invoked skill (`disable-model-invocation: true`) gets a one-line human summary; a model-invoked skill front-loads what it is, then one trigger per distinct case, no synonyms. The listing truncates it at 250 characters
- Write steps that end on a checkable, exhaustive done-condition ("every file in scope checked"), and state each target behavior positively; keep a prohibition only for a hard guardrail, paired with what to do instead
- Give each rule one home: point to the shared reference, template or script `--help` that owns it instead of restating it, and cut any sentence the model would follow untold
- Name a recurring behavior with one existing word (a _relay_, a _tight_ loop) and reuse that word instead of re-explaining the behavior

## Skill-Specific Guidelines

### Argument Conventions

Skills take arguments like a standard CLI: every discrete value is a named option, and only free text is positional.

Notation in `argument-hint` and Definitions:

- `<value>` is a required placeholder
- `[...]` is optional
- `a|b` is alternatives (`-t|--type`)
- `...` is repeatable (`[-r|--reviewers <name>...]`)

Rules:

- **Options**: every discrete value (a name, a type, a number, a path, a PR, a ref) is an option with a short and a long name: `-t|--type <type>`. `--type=<value>` works too. Long names are kebab-case; short names are one letter, lowercase first, uppercase only when the lowercase letter is taken
- **Required or optional**: a required option is bare (`-t|--type <type>`), an optional one is bracketed (`[-b|--base <branch>]`) and documents its default
- **Flags**: boolean switches are optional and take a short name too (`[-D|--draft]`). Presence turns the behavior on
- **Repeatable values**: `...` marks an option given several times (`-r claude -r codex`); a comma-separated value (`-r claude,codex`) is accepted too
- **Free text**: one trailing positional, for prose the user types (`<question>`, `[context]`). Nothing else is positional
- **Subcommands**: a skill that is a set of actions (`esp-config`) takes the action as a leading positional (`<action>`); its values are still options
- **Order**: subcommand, flags, required options, optional options, free text
- **Keep the hint short**: it is display text only. The skill body spells out how to read each option, by both names ("If `-n` or `--dry-run` is present, list changes without writing")

Reserved short letters keep one meaning in every skill: `-h` help, `-v` verbose, `-q` quiet, `-f` force, `-o` output, `-n` dry-run, `-y` yes (skip confirmation).

Plugin-wide short letters keep one meaning in every skill:

- `-d|--run-dir <path>`
- `-i|--interactive <mode>`
- `-r|--reviewers <name>...`
- `-p|--pr <pr>` or `-p|--plan <path>` (no skill takes both)
- `-u|--resume`

Examples:

- `<question>` - free text only
- `-t|--type <type> [context]` - required option, free text
- `[-D|--draft] [-b|--base <branch>]` - flag, optional option
- `[-a|--amend] [-t|--type <type>] [-d|--run-dir <path>] [context]` - flag, options, free text
- `<action> [-P|--project] [-k|--key <key>] [value]` - subcommand, flag, option, free text

### Argument Access

Read options by name from `Arguments: $ARGUMENTS` in the Values subsection, and keep the fallback line below it for harnesses that do not substitute it. Positional substitutions (`$ARGUMENTS[N]`, `$N`) shift when an option is added or omitted, so options-based skills do not use them.

### Forked Context Skills

In Claude Code, `context: fork` runs a skill in isolation without conversation history: its content becomes the subagent's prompt, so reserve it for skills with explicit task instructions. Other harnesses run the skill in the current session, so its instructions must also work there.

### Lists Over Tables

A skill is read in raw form, where a table is hard to scan and easy to break. Write a list of `**Key**: effect` items, or one sentence per option, so each item keeps every value its row would hold, for example `- **merge.method** (default repo): the merge method`.

Keep a table only when the reader compares several attributes across many rows and a list would repeat the same labels on every item, such as a matrix of check marks. A config key with its default and its effect is still a list, even for ten or more keys.

## Instructions

1. **Validate the name**: kebab-case with the plugin prefix (`esp-` in esp-skills), at most 64 characters, no leading, trailing or doubled hyphen, describes the action, and unused: a search for `<skill-name>` across `plugins/*/skills/` finds no existing directory.
2. **Create the directory** `plugins/<plugin-name>/skills/<category>/<skill-name>/` in the plugin the user names, else `esp-skills`, reusing an existing category when one fits. When the plugin's `.claude-plugin/plugin.json` has a `skills` array, add `./skills/<category>/<skill-name>` to it so the skill ships.
3. **Read the template** [action-skill-template.md](references/action-skill-template.md) in full.
4. **Write SKILL.md** from the template and `[context]`: frontmatter on line 1 with the fields that apply, every required section, the optional ones that apply, and every value defined as an option per [Argument Conventions](#argument-conventions). Supporting files go under `references/`, `scripts/` or `assets/`, each linked from SKILL.md. Always write `agents/openai.yaml` with `interface.display_name`, `interface.short_description` and `policy.allow_implicit_invocation`, per the template's PORTABILITY rules: `false` only when the skill sets `disable-model-invocation: true`, `true` otherwise.
5. **Validate**: when the repository has `pnpm validate`, run it and fix every error it reports (it checks the mechanical rules: strict YAML frontmatter, placeholders, name, sections, links, arguments and option letters, tables, size, ASCII, the Codex invocation policy). Then check what no script can, until every check passes:
   - The `description` follows the invocation rule in Core Principles
   - Every step ends on a checkable done-condition, and any table left is a true grid
   - The options follow the order of [Argument Conventions](#argument-conventions), and the body reads each option by both names
   - The prose is US English, and each rule has one home
   - The prose follows PORTABILITY: actions instead of tool names, other skills named bare, paths relative to the skill's directory, model tiers instead of model names
   - Without `pnpm validate`, check the template's structure and the Argument Conventions by hand as well

## Output Guidance

Provide a brief confirmation message:

**On success:**

```text
Created skill: esp-review-code
Location: plugins/esp-skills/skills/review/esp-review-code/SKILL.md
Invocation: /esp-skills:esp-review-code (Claude Code), $esp-review-code (Codex)

Files created:
- SKILL.md
- references/api-docs.md (if applicable)

Next steps:
- Test the skill with /esp-skills:esp-review-code in Claude Code and $esp-review-code in Codex
- Verify each harness loads it appropriately
- Add the skill to the plugin README, including its example section, and to CHANGELOG.md
```

**On error:**

```text
Failed to create skill: <error description>
```
