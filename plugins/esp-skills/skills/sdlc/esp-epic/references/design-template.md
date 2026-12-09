# Design Template

The technical design esp-epic writes before it splits the work: the architecture, the technical decisions and the alternatives they rejected. It is the stable record of how and why the epic is built this way; the index stays the operational tracker of the loop. Paths here are relative to this file's directory: resolve them to absolute paths before running a command.

## Writing Rules

- **Audience**: an engineer who joins later and asks why the work is built this way, and the agents of the loop, which read the decisions a milestone cites
- **Decisions**: the `D<n>` entries (see Decisions in [requirement-docs.md](../../../../references/requirement-docs.md)), only the ones with a real impact: an architecture, a data model, an external service, a migration path, a rule every milestone follows. Each cites the requirement or question it answers. Without a PRD, the product decisions the question rounds settled go in a `### Product` subsection as `P<n>` entries, above a `### Technical` one
- **Requirements**: with a PRD, the design says how each `R<n>` is met, by component, and names the ones it defers or decides against, with the decision that says so
- **Alternatives Considered**: each architecture option the question rounds weighed, with its pros and cons, the kept one first
- **Diagrams**: arrow notation for a flow, Mermaid for a structure (see the esp-markdown skill)
- **Open questions**: in the questions document, never in the design. A section the open question leaves undecided says so and cites its `Q<n>`
- **Sections**: leave out a section with nothing to say (no data change, no rollout concern)

## Template

```markdown
# Design: <Title>

**Type**: Design
**Status**: draft
**Updated**: <YYYY-MM-DD>
**PRD**: [prd-<slug>.md](prd-<slug>.md)
**Plan**: [00_<slug>.md](00_<slug>.md)
**Open questions**: [questions-<slug>.md](questions-<slug>.md)

## Summary

<The approach in one paragraph: what is built, the main components, and the choice that shapes the rest.>

## Context

- **Today**: <the parts of the system the work touches, with their paths>
- **Constraints**: <rules, limits, gates and conventions the design respects>
- **Verified facts**: <library versions, API facts and limits, with their source and date>

## Architecture

<The components, their responsibilities and how they talk to each other, with a diagram when it helps.>

### Data Model

<The entities and fields added or changed, and the migration they need.>

### Interfaces

<The APIs, events, commands or files other parts depend on, and their contract.>

## Requirement Coverage

- **R1 <title>**: <the components that meet it>
- **R5 <title>**: deferred (D3)

## Alternatives Considered

### <Kept option>

- ✅ <pro>
- ❌ <con>

**Kept**: <why>

### <Rejected option>

- ✅ <pro>
- ❌ <con>

**Rejected**: <why>

## Risks

- **<Risk>**: <impact, and how the design reduces it>

## Rollout and Migration

<Feature flags, data migration, backward compatibility, the order of the release.>

## Decisions

- **D1 <Title>** (<YYYY-MM-DD>, answers Q3): <the decision>. Rejected: <option> (<reason>)
```

- **Status**: `draft` until the owner approves it, then `approved`. A `--design-only` run ends at `draft` or `review`
- **Links**: drop the PRD line when the epic has none, and the Plan line until the index exists
- **Repository conventions**: when the repository's task documents carry frontmatter, the header lines move into it, with the type the repository uses for design documents
