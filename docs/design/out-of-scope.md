# Out of scope

Part of [the design](../design.md).

**Politburo keeps mail and topology, never the state of work** (decided 23 Dec 2026, #295). Who has a piece of work, whether it is started, blocked or done, and where it stands are kept in the system of record, such as an issue tracker. Politburo may carry a message that names a piece of work. It does not store a fact about that work, decide by one, or show one. The design once ruled out task management and then let claims in because they only pointed at an item; a claim with a holder and a status is a state of work, so that opening is closed, and assignments, claims and briefs are set aside (see "Considered and set aside").

The control plane is a transport with identity and policy, and it stays that way by refusing six jobs.

- **Task management.** The unit of work lives in an external system of record, such as GitHub issues and pull requests or a ticket tracker. A message may name one item by its reference; nothing in the control plane records who has it or how it stands.
- **Workflow decisions.** The control plane never reassigns work, orders a queue or decides what stalled work means. It reports to whoever holds the direct grant.
- **Permission approvals.** An action refused in one session needs a person's own word in that session. The control plane can carry a message about the block, never the approval.
- **Scheduling shared resources.** Review slots and similar rate limits stay with the agent that owns them. Timed delivery is the only help offered.
- **Making inbound content safe.** Policy decides who may send. A message from another account is still untrusted text, and a woken session should run with a tight permission profile of its own.
- **A2A interoperability.** Every agent here speaks MCP to the control plane, and no outside A2A caller exists yet. A front door for one can be added at the edge later without changing anything inside.
