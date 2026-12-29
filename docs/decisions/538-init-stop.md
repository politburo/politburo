# Which CLIs init writes the stop hook for, and beside a person's own (#538)

`init` writes the `Stop` line only for a CLI after 0.25.0, the last release before `hook stop`, since an older CLI refuses the command the line runs; a pre-release of 0.25.1 counts as before it. A person's own `Stop` hooks are left as they are, as their prompt-submit hooks are, with init's stop hook joined among them recognised and named but never moved, since one that runs another version holds the turn just as well; an earlier `init`'s kit with no `Stop` is refused, as any earlier version's is, with a sentence saying that `--replace` also adds the stop hook, which is how such a kit is told how to add it.

Decided by the author in PR B of issue #538, 29 Dec 2026, for the lead to confirm on the pull request.
