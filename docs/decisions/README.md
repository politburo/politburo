# Decisions, one file each

Each decision the project takes since issue #505 is a file of its own in this folder, named by the issue it was taken for: the issue's number, a hyphen and a few lowercase words, such as `505-one-file-per-decision.md`. One issue that takes several decisions gives each its own words after the same number. Find one by listing the folder, or by its issue's number, since a listing sorts the names as text and puts `1000-…` before `505-…`; this page lists none, so that no two pull requests edit the same line. The decisions taken before #505 are the rows of the table in [docs/decisions.md](../decisions.md), which is kept as it stands and takes no new row.

A decision file is added in the same pull request as the change that acts on it. It holds a heading that names the question, then the decision and its reason in two or three sentences, and a last line saying who decided and when, with the rest in the section of [the design](../design.md) it is about or in the pull request:

```markdown
# The question, with its issue (#505)

What was decided, and why, in two or three sentences.

Decided by the owners, 28 Dec 2026.
```

`tools/check/decisions.test.ts` fails a file here that is not named by an issue, and a new row in the old table.
