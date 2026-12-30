# Where does a web rule belong? (#601)

[The core decides what the CLI would also need to know](../design/web-view.md#where-a-rule-belongs), so both clients share access and attention rules. A route runs the reads its page needs. A reply takes one command and a bulk receipt takes one per delivery. A pure presenter prepares the answer and synchronous components render HTML. Stimulus handles behaviour, with the boundaries enforced by checks.

Only the web view combines mail across workspaces. Keep those rules in an immutable [inbox](../design/web-view.md#one-inbox-across-workspaces) in `@politburo/web` and the timed reads in one function at the edge. This needs no separate workflow layer.

Decided by the maintainer, 30 Dec 2026.
