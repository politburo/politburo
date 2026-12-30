# Where does a web rule belong? (#601)

[The core decides what the CLI would also need to know](../design/web-view.md#where-a-rule-belongs), so both clients share access and attention rules. A route calls one operation, a pure presenter prepares its answer and synchronous components render HTML. Stimulus handles behaviour, with the boundaries enforced by checks.

Decided by the maintainer, 30 Dec 2026.
