# Question Rounds

Paths here are relative to this file's directory, the plugin's `references/`: resolve them to absolute paths before running a command.

How a planning skill (esp-prd, esp-epic) aligns a document with its owner: rounds of questions, each one built on the answers of the last, until no open point would change the document. Each skill states what it asks; this file states how.

## Asking

Ask the user, with the session's question tool if it has one, otherwise in plain text.

- In Claude Code, the question tool takes up to four questions per call: batch related questions in one call, and make several calls for a longer round
- **Stand alone**: each question names its subject, so it reads without the conversation around it, and gives the evidence behind it in a short clause (what the code does today, what a source says)
- **Options**: two to four, each with its trade-off in one line. The recommended option comes first, marked as recommended, whenever the context supports one. With no basis for a recommendation, say so in the question
- **Plain language**: write for the reader the skill serves. A technical question to a non-technical reader explains the term and the consequence of each option in product words (cost, delay, what users see), not in implementation words
- **Classes**: ask the B-Scope and B-Decide points only (see [decision-policy.md](decision-policy.md)), and decide the A-Fix points with the recommended option

## Leaving a Question Open

A question the reader cannot answer yet is not a blocker. When a question may not be answerable now (it needs data, another person, an engineer, a test), add an option to leave it open, or to defer it to engineering for a technical question in a product document. A question left open goes to the questions document (see [requirement-docs.md](requirement-docs.md)) with its options and the recommended one, and the document states what stays undecided.

## Rounds

- **How many**: as many as the request leaves open. A clear request gets no question at all; an unclear one may take several rounds and twenty or more questions
- **Order**: the questions whose answers shape the others first (the problem and the scope before the details, the architecture before the split)
- **Follow-ups**: an answer that opens new points gets them in the next round. An answer in free text that departs from every option is read in full and followed: it may change the scope, ask for a different option, or ask a question back
- **Done**: when no open point would change the document, or every remaining one is in the questions document

## Recording

- Every answer with a real impact becomes a decision in the document of its nature (see Decisions in [requirement-docs.md](requirement-docs.md)), dated, with the rejected options. An answer that only confirms a detail goes into the document's text with no decision entry
- **Non-interactive session**: ask nothing. Take each recommended option, record it as a decision marked `assumed`, and add a question to confirm it to the questions document
