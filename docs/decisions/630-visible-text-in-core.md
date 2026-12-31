# Where do the visible text rules live once the web view needs them? (#630)

In the core, as `visible-text/visible-text.ts`, exported for the CLI and the web view alike, since a change to how another party's text is shown is one both clients need. The CLI keeps only what is its own: the note printed beside an escaped body, and how it names a value given as an id that matches none it keeps, by its first characters and its length, so a pasted token is never printed whole.

Decided by builders-3 for [#630](https://github.com/politburo/politburo/issues/630), 30 Dec 2026.
