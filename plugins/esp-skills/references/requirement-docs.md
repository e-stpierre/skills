# Requirement Documents

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command.

The documents that carry a request from the product requirement to the shipped code, and the rules every skill that writes them follows: esp-prd writes the PRD, esp-epic writes the design and the epic plan, and both keep the questions document. Each document can be written alone, from any source, and refined later.

## Folder

One request, one folder: `<YYYY-MM-DD>_<slug>/`, where the date is the day the folder is created and never changes. The skill that creates it picks its place (see Output Folder in each skill), and the next skill writes beside it.

- `prd-<slug>.md`: the product requirement (esp-prd): what is built, for whom, why, and how at the product level
- `design-<slug>.md`: the technical design (esp-epic): the architecture and the technical decisions
- `questions-<slug>.md`: the open questions of both documents
- `00_<slug>.md`, `<NN>_<milestone-slug>.md`, `prompt-<slug>-loop.md`: the epic plan (esp-epic, see [loop-plan.md](loop-plan.md))

A small request (a bug, a chore, a story) has only a PRD and its questions document: esp-ship takes the PRD as its task.

## Recognizing a Document

A skill reads a document as a PRD or a design when its file name starts with `prd-` or `design-`, or when its header line says `**Type**: PRD` or `**Type**: Design`. Any other document (meeting notes, a spec, an issue, an export from another tool) is a source: the skill reads it and writes its own document from it. Read the other documents of the same folder with it: a PRD comes with its questions document, a design with its PRD.

## IDs

IDs are stable for the life of the folder: never renumber one, and never reuse the ID of a removed item. Plans, commits and pull requests may cite them; code and comments never do.

- **`R<n>`**: a requirement of the PRD. A removed requirement keeps its heading with `Removed <date>: <reason>`, so the plans that cite it still resolve
- **`P<n>`**: a product decision, in the PRD
- **`D<n>`**: a technical decision, in the design
- **`Q<n>`**: an open question. The questions document holds the next free number on its `**Next ID**` line, so a removed question never frees its ID

## Decisions

A decision records a choice with a real impact, one that someone may revisit later to understand why the work is built this way: scope, behavior users notice, an external service, a data model, a cost, a rejected alternative that looked attractive. A routine choice (a name, a format, a default nobody would question) is not recorded.

A decision goes to the document of its nature: a product decision (`P<n>`) to the PRD, a technical one (`D<n>`) to the design. A skill that settles a decision of the other nature appends it there, and edits nothing else in that document.

```markdown
- **P3 Card payments only at launch** (2026-12-08, answers Q2): PayPal waits for a second phase. Rejected: PayPal at launch (a second integration for under 5% of the requests)
- **D4 Store sessions in Redis** (2026-12-09, supersedes D1): the session count outgrew the database table. Rejected: a bigger table and an index (the cleanup job still locks it)
```

- **Entry**: the ID and a short title in bold, then the date and its links in parentheses (`answers Q<n>`, `supersedes P<n>`, `assumed`), then the decision in one line or a short paragraph, then the rejected options with the reason when there were any
- **Append only**: a decision that replaces an earlier one says `supersedes <ID>`, and the earlier one stays with `superseded by <ID>` added to its parentheses
- **Assumed**: a decision taken without the owner (a non-interactive session, or an answer the owner delegated) is marked `assumed`, and the questions document gets a question to confirm it

## Questions Document

`questions-<slug>.md` holds only open questions, whoever owns them: product, engineering, or someone outside the team. It is empty of history:

- **Answered**: the answer becomes a decision in the PRD or the design (see Decisions), with `answers Q<n>`, and the question leaves this document
- **No longer relevant** (the scope dropped it, another decision made it moot): removed, with no decision unless its removal is itself a choice worth recording
- **Loop entries**: a `Merge blocked: ...` entry that the epic loop writes is resolved by the owner, then removed by the next iteration (see the loop prompt of esp-epic)

An open question never blocks the writing of a document: the document states what the question leaves undecided, and the question names what it blocks.

### Template

```markdown
# Open Questions: <Title>

**Next ID**: Q4
**Documents**: [PRD](prd-<slug>.md), [Design](design-<slug>.md)

Only open questions live here. An answered question becomes a decision in the PRD (product) or the design (technical) and leaves this list; a question that no longer matters is removed.

## Q2 Which payment providers at launch?

**For**: product
**Owner**: <a person or a role>
**Raised**: 2026-12-08 by esp-prd
**Blocks**: R4, the checkout flow

<Why it matters, what is known, and what each answer changes.>

**Options**:

- Card only (recommended): one integration, covers 95% of the requests
- Card and PayPal: more coverage, a second integration and its fees
```

- **For**: `product` or `engineering`. An engineering question the PRD deferred is answered in the design
- **Blocks**: the requirements, decisions, milestones or flows that wait on it, or `nothing yet`
- **Options**: the recommended one first, when there is one
- With no open question, the document keeps its header and says `None.`
