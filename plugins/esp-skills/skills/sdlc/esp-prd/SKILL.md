---
name: esp-prd
description: Product requirement document (PRD) for a bug, chore, story, epic or product, from code, web and document context and question rounds. Use to define what to build and why before planning it, or to refine an existing PRD.
argument-hint: "[-s|--skip-review] [-e|--edit <path>] [-t|--type <type>] [-c|--code <path>...] [-o|--output <dir>] [context]"
---

# ESP PRD

## Overview

Help a product owner, technical or not, define a requirement of any size: what is built, for whom, why now, and how at the product level. Explorer subagents gather the context the request needs (the code that exists today, the web, the source documents), question rounds clarify the intent, surface problems and propose improvements and alternatives, and the result is a PRD with its product decisions, the alternatives it rejected, and a questions document for what stays open. The PRD is a starting point for the esp-ship skill (a bug, a chore, a story) or the esp-epic skill (an epic, a product), which makes the technical calls.

`inputs -> size -> explore -> [question rounds] -> confirm understanding -> write PRD and questions -> check -> [review -> question rounds] -> report`

## Arguments

### Definitions

- **`[-s|--skip-review]`** (optional): Skip the review step: the skill ends after the checks of the written documents.
- **`[-e|--edit <path>]`** (optional): An existing PRD to refine or update, or its folder: `[context]` is then the change, or empty to work through its open questions and gaps (see Refining a PRD).
- **`[-t|--type <type>]`** (optional): The size of the request: `bug`, `chore`, `story`, `epic` or `product`. Defaults to the size inferred from the request, shown in the understanding check.
- **`[-c|--code <path>...]`** (optional): A repository checkout the request concerns, given several times for several repositories. Defaults to the git repository of the current directory, and to the repositories the request names.
- **`[-o|--output <dir>]`** (optional): Folder of a new PRD. Defaults to a `<YYYY-MM-DD>_<slug>/` folder beside the repository's existing task folders, shown in the understanding check (see Output Folder). Ignored with `--edit`: the PRD's folder is used.
- **`[context]`** (required unless `--edit`): The request: free text, one or more paths to documents (notes, a spec, a review, a document from another tool), an issue URL or `#<number>`, a web URL, or a mix of these.

### Values

Arguments: $ARGUMENTS

If the line above holds no arguments or an unreplaced placeholder, read them from the message that invoked this skill.

## Additional Resources

- For the folder, the IDs, the decision entries and the questions document, see [requirement-docs.md](../../../references/requirement-docs.md): read it in step 3
- For how to ask, leave a question open and record the answers, see [question-rounds.md](../../../references/question-rounds.md): read it before the first question round
- For the classes A-Fix, B-Decide and B-Scope, see [decision-policy.md](../../../references/decision-policy.md): read it before the first question round
- For the explorer focuses and the brief, see [explore.md](references/explore.md): read it in step 5
- For the PRD sections by size and the PRD template, see [prd-template.md](references/prd-template.md): read it in step 8
- For the reviewer brief and how to act on its findings, see [review.md](references/review.md): read it in step 10
- For the explorer model, see [model-selection.md](../../../references/model-selection.md): read it when `defaults.models.explorer` is not set

## Core Principles

- The PRD answers the product questions: the problem, the users, the outcome, the scope, the behavior and its acceptance. It uses the code for context and for feasibility, and leaves the architecture to the design: a technical choice enters the PRD only when it changes what users get, what it costs or when it ships
- Write for a reader who may not be technical: plain words, every technical term explained the first time, the consequence of a technical fact stated in product terms (cost, delay, risk, what users see)
- **Critical: ask only what changes the PRD.** A question exists to settle a point the inputs leave open. When the inputs are clear and complete (a full document with every detail), ask nothing and go to the understanding check: zero questions is a valid outcome. Never ask a question to confirm what the inputs already state, or to reach a number of rounds
- Challenge the request: surface conflicts with the code, gaps, risks and cheaper alternatives, and propose improvements, each as a question with a recommended option, when one is worth the reader's time
- Open questions never block: the PRD states what stays undecided, and the questions document holds every open question
- This session orchestrates and writes: explorers and the reviewer return reports, and only this session edits the documents
- Follow the repository's conventions for task documents (folder, naming, frontmatter, the docs skill and the markdown skill it requires) and the esp-markdown skill for every document
- Run every script as a shell command. Paths are relative to this skill's directory (a reference file's paths are relative to that file). Resolve a path to an absolute one before running a command with it: commands run from the user's repository

## Skill-Specific Guidelines

### Configuration

Read the defaults once at the start, from the repository the request concerns (`--project-dir <repo-root>`, or the current directory outside a repository):

```bash
node "../../../scripts/config.mjs" get defaults --project-dir <repo-root>
```

If the command exits with code 1 (invalid config), report its error and stop. If it cannot run at all (no `node`), continue with the defaults.

- `defaults.models.explorer` (default the `low` tier): model and effort of each explorer
- `defaults.language` (default `en-US`): language of the documents

### Sizes

The size sets the depth of the context, the questions and the document. Infer it from the request unless `--type` gave it. Ask it in the first question round only when two sizes fit and the choice changes the exploration; otherwise the understanding check shows it:

- **`bug`**: something that does not work as intended. Zero or one explorer, a few questions (the expected behavior, the impact, the scope of the fix)
- **`chore`**: work with no user-facing change (an upgrade, a cleanup, a migration). Zero or one explorer
- **`story`**: one user-facing change that fits one pull request. One to three explorers
- **`epic`**: a feature that spans several pull requests. Two to five explorers
- **`product`**: a new product or a large area of one. Three to five explorers, and the web for the market and the options

Move toward the top of a range when the sources are many or long (each long document gets an explorer of its own), and toward zero when the request and its sources are short and clear: the session then reads them itself.

### Context Sources

Pick the sources the request needs before exploring:

- **Code**: what exists today, what the request changes, the data that exists and the data that does not, and the limits that shape the scope. Use `--code`, the current repository and the repositories the request names. When the request concerns code that none of them holds, ask the user for the checkout paths in the first question round; a user who has none gets a PRD without code context, and the gap is noted in its Context section
- **Web**: external services and their APIs, pricing and limits, standards and regulations, how comparable products solve the problem. Each fact keeps its source and the date checked
- **Documents and issues**: every source of `[context]`, read in full, with each requirement, finding or constraint it states

### Question Rounds

Run them as [question-rounds.md](../../../references/question-rounds.md) says. Cover, in this order, what the request and the context leave open:

1. **Frame**: the repositories to explore when they are unknown, and the size when it is ambiguous (see Sizes)
2. **Intent**: the problem, who has it, why now, the outcome that makes it a success and how it is measured
3. **Scope**: the goals and non-goals, the first phase and what waits, the conflicts between the request and the code
4. **Behavior**: the user flows, the edge cases and failure cases, the acceptance of each requirement
5. **Feasibility**: the technical questions that change the product: which external service, how it is consumed, what it costs, what the code makes easy or hard, the data that does not exist yet. Explain each one, recommend an option, and always offer to defer it to engineering: a deferred question goes to the questions document with `**For**: engineering`
6. **Alternatives and improvements**: a cheaper or simpler way to reach the outcome, a risk the request misses, an improvement worth proposing

Skip every category the inputs already settle: the rounds hold only real open points, and may hold none (see Core Principles). Done when no open point would change the PRD, or every remaining one is in the questions document.

### Understanding Check

Before writing the PRD, show the user the understanding it will be built on, short enough to read in under a minute:

```markdown
**Building**: Saved searches with email alerts for signed-in users (story)

**Folder**: `docs/tasks/2026-12-08_saved-searches/`

**Why**: users re-run the same search daily; support gets 40 requests a month for alerts

**Key decisions**:

- One email per day as a digest, not one per new result
- Up to 10 saved searches per user; no alerts for anonymous users
- Email only at launch; push notifications later

**Open**: Q1 the digest send time (product), Q2 the email provider limits (engineering)
```

- Cover what is built and for whom with the size, the folder (see Output Folder), why, the three to six decisions with the most impact, and the open questions by ID. Bullet points, one line each, no section that has nothing to say
- Ask the user to reply with adjustments or to confirm it as is. Apply every adjustment, ask a follow-up only when an adjustment opens a new point, and show the check again only when the adjustments changed the scope
- In a non-interactive session, skip the check and put the same summary at the top of the report

### Output Folder

A new PRD gets a folder of its own (see Folder in requirement-docs.md): `--output` when given; else, when the repository already holds epic or task folders (an `00_*.md` index, a `tasks` folder named in `AGENTS.md` or `CLAUDE.md`), a new `<YYYY-MM-DD>_<slug>/` folder beside them; else `docs/tasks/<YYYY-MM-DD>_<slug>/` in the repository; outside a repository, `<YYYY-MM-DD>_<slug>/` in the current directory. Without `--output`, the understanding check shows the path, and the user may change it there.

### Refining a PRD

With `--edit`, read the PRD, its questions document and the other documents of its folder (a design, an epic index) before anything else:

- **The change**: `[context]` (new findings, a new scope, feedback from a stakeholder, a source document) is applied, and the questions it raises are asked
- **No change given**: work through the open questions of the questions document first, then the gaps the checks of step 9 find
- **A source that is not a PRD**: a document from another tool or a free-form spec, passed as `[context]` without `--edit`, is a source: write a new PRD from it, keeping its content and its decisions
- **IDs and decisions**: keep every ID (see IDs in requirement-docs.md); a new requirement takes the next number, and a replaced decision is superseded, never rewritten
- **Downstream**: when the folder holds a design or an epic plan, the report names the requirements and decisions that changed, and recommends the esp-epic skill with `--epic` to realign the plan

## Instructions

1. **Parse arguments**: read each option by its short or long name (`-s` or `--skip-review`, `-e` or `--edit`, `-t` or `--type`, `-c` or `--code`, `-o` or `--output`; `--type=<type>` works too) and the trailing `[context]`. No `[context]` without `--edit`, an `--edit` path that holds no PRD, or a `--type` outside the five sizes is a usage error: report it and stop. Done when the mode (new or refine) and the request are known.
2. **Load configuration** (see Configuration), with `<repo-root>` the git root of the current directory, or the current directory outside a repository. Done when the read succeeded or the defaults apply.
3. **Read the inputs**: read [requirement-docs.md](../../../references/requirement-docs.md), every document path of `[context]` in full, an issue with `gh issue view`, a web URL, and with `--edit` the PRD and its folder (see Refining a PRD). Read the repository's `AGENTS.md` and `CLAUDE.md` when there is one. Done when every input is read.
4. **Size the request and plan the context**: infer the size (see Sizes), pick the context sources (see Context Sources) and the explorer focuses. When the repositories or the size need the user, ask them now, as the frame round of the question rounds. Done when the size, the sources, the focuses and the number of explorers are set.
5. **Gather context**: delegate each focus to a read-only explorer subagent with a fresh context window, briefed as [explore.md](references/explore.md) shows, with the model and effort of the `explorer` role, in parallel when the harness supports it, otherwise one after another. With zero explorers, or without subagents, cover the same focuses in this session.
   - In Claude Code, use the built-in `Explore` agent type with the `explorer` model.
   - Done when every focus has reported, and each fact the PRD needs has a path or a source.
6. **Align with the user**: run question rounds (see Question Rounds) on the points the inputs leave open, or none when they leave none. Done when no open point would change the PRD, or every one is in the questions document, or recorded as assumed in a non-interactive session.
7. **Confirm the understanding**: show the understanding check (see Understanding Check) and apply the user's adjustments. Done when the user confirmed it, with every adjustment applied, or the session is non-interactive.
8. **Write the documents**: read [prd-template.md](references/prd-template.md) and write `prd-<slug>.md` with the sections of the size, then `questions-<slug>.md` with every open question (see Questions Document in requirement-docs.md). Each requirement gets an `R<n>` ID and checkable acceptance criteria; each decision with a real impact gets a `P<n>` entry with its rejected options; the Alternatives Considered section holds the options that shaped the solution with their pros and cons. Done when every answer of the question rounds and every adjustment of the understanding check is in the PRD, as text or as a decision, and every open point is in the questions document.
9. **Check**: read both documents as a reader who saw none of the questions, and fix each gap:
   - Every requirement has an ID and at least one checkable acceptance criterion
   - Every decision has its ID and date, and every answered question left the questions document
   - The questions document holds only open questions, each with what it blocks, and its `**Next ID**` is above every ID used
   - No placeholder or `{{` is left, and every relative link resolves
   - Done when every check passes on both documents.
10. **Review** (unless `--skip-review`): read [review.md](references/review.md) and delegate the review to one subagent with a fresh context window and the session model (pass no model), briefed as review.md shows. Without subagents, run the brief in this session. Act on its findings as review.md says, with question rounds for the B points, then check again (step 9).
    - In Claude Code, use the `general-purpose` agent type.
    - Done when every finding is applied, answered or rejected with a reason, and step 9 passes again.
11. **Report** (see Output Guidance). Done when the report names every written file and the next step.

## Output Guidance

A short report: the folder, the size, the decisions, what is left open, and the next step. The next step depends on the size: the esp-ship skill on the PRD for a bug, a chore or a story; the esp-epic skill on the PRD for an epic or a product.

```markdown
### PRD: Saved searches (story)

**Folder**: `docs/tasks/2026-12-08_saved-searches/`

- `prd-saved-searches.md`: 6 requirements, 4 decisions, 2 alternatives rejected
- `questions-saved-searches.md`: 2 open questions (1 product, 1 for engineering)

**Context**: 2 explorers (search module, web: notification limits). **Questions**: 3 rounds, 11 answered
**Review**: 5 findings, 3 fixed, 1 answered, 1 rejected (already covered by R4)

Next: ship it with the esp-ship skill on `docs/tasks/2026-12-08_saved-searches/prd-saved-searches.md`, once Q1 is answered or accepted as open.
```

For a refinement, list the requirements and decisions added or changed, the questions closed and opened, and the documents downstream to realign. In a non-interactive session, list each assumed decision.
