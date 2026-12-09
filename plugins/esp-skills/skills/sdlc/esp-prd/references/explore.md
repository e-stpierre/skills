# Explore

How esp-prd splits the context gathering into explorer subagents, and the brief each one gets. The size of the request sets how many (see Sizes in SKILL.md).

## Focuses

Give each explorer one focus, so their reports do not overlap:

- **Product area**: one per part of the code the request touches (an app, a module, a service): what users can do there today, the data it stores and the data it does not, the rules and limits that shape the request, and how large the change looks (reuse, extend, or new)
- **Source documents**: a long source (notes, a spec, a review, research) read in full, every requirement, finding, constraint and open point listed with where it is, so none is dropped
- **Web**: the external services the request may use (what they offer, their API, pricing and limits), the standards or regulations that apply, and how comparable products solve the problem, each fact with its source URL and the date checked
- **Existing documents** (refining a PRD with a design or an epic beside it): what the downstream documents decided and built, and which of them a change would contradict

## Brief

Each explorer gets a self-contained prompt:

```markdown
You gather context for a product requirement document (PRD). Its readers may not be technical: report what the
facts mean for the product, not only where they are. Read only: change no file.

Repository: <repo-root, or "none">
The request: <the request, or the source documents with their paths>
Your focus: <focus and what it covers>
Already known: <facts from the inputs, so you do not repeat them>

Report, in at most about 80 lines:

- Today: what exists, each fact with its file path or its source URL and the date
- Product impact: what users can and cannot do today, the data that exists and the data that does not, in plain words
- Feasibility: what the request reuses, what is new, the external services and their cost and limits, and what
  looks hard or risky, with the reason
- Problems: conflicts between the request and what exists, gaps, risks, and anything already done
- Questions: what only the owner can decide, each with the options you see and the one you would pick
```
