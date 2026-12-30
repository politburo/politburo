# Where does a web rule belong? (#601)

[The core decides what the CLI would also need to know](../design/web-view.md#where-a-rule-belongs), so both clients share access and attention rules. Routes handle I/O, pure presenters prepare answers and synchronous components render them. Only the web view needs to combine workspace answers, so the immutable inbox belongs in `@politburo/web`.

Decided by the maintainer, 30 Dec 2026.
