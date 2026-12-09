# PRD Template

The sections of a PRD, which of them each size keeps, and the template esp-prd fills. A section with nothing to say for this request is left out, never filled with filler.

## Sections by Size

- **`bug`**: Summary, Problem (current behavior, expected behavior, how to reproduce, impact), Requirements, Decisions, Context
- **`chore`**: Summary, Problem (why now, what it costs to wait), Goals, Non-Goals, Requirements, Risks and Dependencies, Decisions, Context
- **`story`**: every section but Scope and Phasing, with User Flows kept short
- **`epic`** and **`product`**: every section

## Writing Rules

- **Summary first**: three to five lines a stakeholder reads alone: what, for whom, why now, and the outcome
- **Requirements**: one `R<n>` heading each, the behavior in user terms, its priority (`Must`, `Should`, `Could`), and its acceptance criteria as checkable statements. A requirement states what, never how the code does it
- **Solution Approach**: the shape of the solution at the product level (the flows, the screens or entry points, what changes for users, the phases), and the technical facts that shaped it, each in product terms
- **Feasibility**: what the code and the outside world allow: what exists and is reused, what is new, the external services and their cost and limits, and the questions deferred to engineering by their `Q<n>`
- **Alternatives Considered**: each option that shaped the solution, with its pros and cons and why it was kept or rejected. The kept option comes first
- **Decisions**: the `P<n>` entries (see Decisions in requirement-docs.md), only the ones with a real impact
- **Context**: what exists today, the sources with their paths or URLs, and the facts checked on the web with their date. It also states what was not explored (a repository the user could not give)

## Template

```markdown
# <Title>

**Type**: PRD (<size>)
**Status**: draft
**Updated**: <YYYY-MM-DD>
**Open questions**: [questions-<slug>.md](questions-<slug>.md)

## Summary

<What is built, for whom, why now, and the outcome, in three to five lines.>

## Problem

<The problem today, who has it, how often, what it costs them, and why it matters now. For a bug: current behavior, expected behavior, how to reproduce, impact.>

## Users

- **<Persona or role>**: <their need and how they meet the problem today>

## Goals

- <An outcome the work delivers>

## Non-Goals

- <What this work deliberately does not do, and why>

## Success Metrics

- **<Metric>**: <baseline> -> <target>, measured by <source>

## Requirements

### R1 <Short title>

**Priority**: Must

<The behavior, in user terms.>

**Acceptance criteria**:

- <A checkable statement>

## User Flows

### <Flow name>

1. <Step a user takes, and what they see>

**Edge cases**: <empty state, error, limits, permissions>

## Scope and Phasing

- **Phase 1**: <R1, R2: the smallest release that delivers the outcome>
- **Later**: <R5: what waits, and what it waits for>

## Solution Approach

<The shape of the solution at the product level, and the facts that shaped it.>

## Feasibility

- **Reused**: <what exists today and carries over>
- **New**: <what has to be built or bought>
- **External services**: <service, what it does, cost and limits, source and date>
- **Deferred to engineering**: <Q3: the question, in one line>

## Alternatives Considered

### <Kept option>

- ✅ <pro>
- ❌ <con>

**Kept**: <why>

### <Rejected option>

- ✅ <pro>
- ❌ <con>

**Rejected**: <why>

## Risks and Dependencies

- **<Risk or dependency>**: <impact, and how it is reduced or who owns it>

## Decisions

- **P1 <Title>** (<YYYY-MM-DD>): <the decision>. Rejected: <option> (<reason>)

## Context

- **Today**: <what exists, with the paths that show it>
- **Sources**: <documents, issues and URLs used>
- **Not explored**: <what the PRD could not check, if anything>
```

- **Status**: `draft` while the question rounds run or the questions document holds a question for product, `review` when the owner shares it, `approved` when the owner says so
- **Repository conventions**: when the repository's task documents carry frontmatter, the header lines move into it, with the type the repository uses for requirement documents
