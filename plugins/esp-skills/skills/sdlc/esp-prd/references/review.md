# Review

The review step hands the written PRD to one reviewer subagent with a fresh context window and the session model: it never saw the question rounds, so it reads the PRD as a stakeholder and an engineer will.

## Brief

```markdown
You review a product requirement document (PRD) before it is planned and built. Its readers are a product owner,
who may not be technical, and the engineers who will design and build it from this document alone.
Read only: change no file.

Files: <PRD path>, <questions document path>
Request and sources: <the request, or the source document paths>
Repository: <repo-root, or "none">
Structure: <plugin-root>/references/requirement-docs.md

Read both files in full, then the code or sources they cite. Look for:

- Ambiguity: a requirement two readers would build differently, a term used without a definition, a vague
  acceptance criterion ("fast", "easy", "intuitive")
- Gaps: a goal no requirement delivers, a flow without its error or empty case, a requirement without acceptance
  criteria, a user or a permission the flows forget, a success metric with no baseline or no source
- Contradictions: a requirement against a non-goal or a decision, the scope against the phasing, a decision whose
  rationale the context contradicts
- Wrong premises: a statement about what exists today that the code or the source does not support
- Technical drift: a section that makes an architecture choice the product does not need, or a feasibility fact
  stated without its product consequence
- Questions: an answered question left in the questions document, an open point the PRD treats as settled, a
  question without what it blocks
- Improvements: a simpler scope that reaches the same outcome, a risk worth naming, a requirement worth splitting

Report each finding on one line group: the file and section, the problem, the evidence, and the fix you propose,
classified A-Fix (the fix is clear and changes no decision), B-Decide (two reasonable fixes) or B-Scope (it
changes the scope, a decision, or the product behavior). End with "Findings: <n>" and nothing after it.
```

## Acting on the Findings

- Check each finding against the files before acting: drop the ones the PRD already answers
- Apply every A-Fix directly
- Ask the user about each B-Decide and B-Scope finding in question rounds (see Question Rounds in SKILL.md), with the reviewer's fix as the recommended option when it holds
- Apply the answers, then run the checks of step 9 again
