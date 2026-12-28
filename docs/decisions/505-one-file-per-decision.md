# Where a decision is recorded (#505)

From this step on, each decision is a file of its own in `docs/decisions/`, named by its issue, and the table in `docs/decisions.md` stays as the record of the decisions before it, its rows not moved. A new row at the top of one table was a line that every open pull request edited, which on 28 Dec 2026 alone cost at least four pull requests a rebase; a file per decision is edited by its own pull request alone, and the folder's listing is the index, so nothing else needs keeping by hand. A check fails a new row in the old table and a decision file not named by an issue.

Decided by the owners, 28 Dec 2026.
