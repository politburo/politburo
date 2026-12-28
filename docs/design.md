# Politburo - A control plane for agent topology and communication across machines, providers and accounts

Tal Rotbart · started 2 Dec 2026 · this copy exported from the working design document on 11 Dec 2026

Politburo is a control plane that gives every agent a durable mailbox, reached through [the CLI](cli.md), so sessions on different accounts can message and direct each other under role-based policy. MCP tools and waking a stopped session are planned. The work itself stays in whatever system already records it, such as GitHub or a ticket tracker; the control plane holds only identity, messages and policy. It keeps mail and topology, never the state of work.

**On the name.** A politburo is a small standing committee that sets direction for a much larger organisation and passes it down through a defined hierarchy. That is the shape of this system: a few positions with the authority to direct, many that carry out the work, and a written structure that says who may tell whom to do what. The name is also inherited. It belonged to an earlier open source project by the same author, a desired-state language for provisioning and orchestrating servers, and this project applies the same idea of declared structure to agents.

## At a glance

```mermaid
flowchart TB
  subgraph sessions["Sessions, on any account"]
    sup["Supervisor session<br/>account A, local or cloud"]
    wa["Worker session<br/>account A, cloud"]
    wb["Worker session<br/>account B, cloud"]
  end
  subgraph cp["Control plane"]
    idp["Identity, policy<br/>positions, roles, grants, charter"]
    mail["Mailboxes<br/>verbatim threads, acks, timed delivery"]
    wake["Wake<br/>ordered methods, presence heartbeat"]
  end
  people["People<br/>hold roles; use the web view and CLI"]
  sor["System of record<br/>where the work is kept, for example GitHub"]
  routine["Cloud routine<br/>each fire starts a new session"]
  sessions <-->|"MCP and CLI out; mail pulled.<br/>No session accepts inbound"| cp
  people -->|"messages, by role grant"| cp
  cp -.->|"references point here"| sor
  cp -->|"one fire per wake"| routine
```

*Sessions only dial out; the control plane holds identity, mail and policy.*

Every session reaches the control plane by outbound calls only. People, the system of record and the routine API each touch one part of it, and a routine fire is how a new session comes into being.

## What it fixes

Each friction observed in a working multi-session setup maps to one mechanism. That setup has a lead agent, a supervising agent and several cloud worker sessions, and all of them named state living in chat as a top problem.

| Friction reported | Mechanism |
| --- | --- |
| Rulings live in chat and are lost when a conversation is summarised | Mailbox threads kept verbatim and re-readable after an ack |
| Replies route to whoever wrote last, so new work can strand a worker | Mailboxes addressed to agents, with an explicit reply-to |
| A session restart changes the peer's address | Agent identity kept separate from the session |
| A send interrupted mid-call has an unknown outcome | A sender-supplied dedupe key, so a retry is always safe |
| Scheduled wake-ups fail silently; agents run their own shell timers | Wake owned by the control plane, plus timed delivery |
| Every relay hop drops detail | Threads readable by grant, and a copy-to on messages |
| The work item alone is not enough to resume work; private rules live outside the system of record | Left to the system of record (#295): what a replacement needs to resume is written there, beside the work item, and Politburo keeps no brief |
| Session names record which worker is on what, and drift | Left to the system of record (#295): who is on what is kept there, and Politburo keeps no state of work |
| A permission refusal cannot be relayed to another session | Not solved: the blocked agent sends an ordinary message to the role that can clear it, and the approval itself stays outside the control plane (#295) |

## Concepts

The control plane stores the kinds of thing below and interprets none of the work they refer to.

| Concept | What it is |
| --- | --- |
| Agent | The durable identity of a position, with a role such as merge supervisor. Its mailbox outlives any session. |
| Session | One running incarnation of an agent, bound to it by enrolment. Sessions are replaceable. |
| Group | A set of positions or people addressed together, such as a team or the holders of a role. Membership is assigned by the control plane, never declared by a session. |
| Mailbox | The set of deliveries to one position or person, delivered at least once. Messages are stored verbatim and stay readable after they are acknowledged. |
| Thread | The messages that share an external reference, such as a pull request or ticket URL. Readable by grant. |
| Work | What positions do, kept in the system of record, such as an issue tracker. Politburo keeps mail and topology, never the state of work: who has a piece of work, whether it is started, blocked or done, and where it stands are kept there. A message may name a piece of work by its reference; the control plane stores no fact about the work, decides by none and shows none. |
| Delivery | One message to one recipient, tracked from stored, through handed over and receipt acked, to processing acked, or to returned: a position's while no session acked its receipt, when its drain ends, and one session's while that session is not done with it, when a later session is bound or the position's drain ends. A mailbox is the set of one position's or one person's deliveries. |
| Grant | A policy rule attached to a role, over a scope of teams: may message, may read threads, or may direct. |
| Workspace | The unit of deployment and isolation. It holds agents from several provider accounts and the users who may manage them. |
| Topology | A named, separately applied structure inside a workspace, such as build or prod. Declared in a file. |
| Team | A node in a topology's tree. Grants are derived from the tree by default. |
| Position | A seat in a team with a role. Each position is one agent; sessions fill it and are replaced. |
| Role | A named preset of grants, such as lead, worker or reviewer. A position's charter is generated from the grants its role holds and the grants that reach it. |
| Template | A registered way to start a session: a routine on a given account, repository and environment. |

A reference is an opaque URI into whatever system records the work: a GitHub issue or pull request, a ticket in a tracker, a document. The control plane stores and matches references and never reads what they point to, so it has no opinion on where a unit of work is kept.

A message carries a sender, its recipients, a reply-to, an optional copy-to, a dedupe key, an optional deliver-at time, an optional reference, and an authority stamp added by the control plane. The minimum version's message (built 16 Dec 2026) carries the sender, one addressee, a kind (`direct` or `inform`), a body of text of at most 64 KiB of UTF-8, an optional reference, the stamp and one delivery per recipient; the command id is the dedupe key. Reply-to, copy-to and deliver-at come with later packages.

Recipients take two forms:

- **One agent.**
- **Multicast to a group:** a copy lands in every member's mailbox, each with its own ack state.

The minimum version (16 Dec 2026) has one addressee per send: one position, or the holders of a person role in a topology, today its owners. A send to a role makes one delivery per holder at the time of the send. Multicast to a team or to the positions holding a role is a follow-up; until then a sender sends once per position.

There is no anycast. A supervising agent assigns work by sending a directive to one named agent, so no pool of workers ever has to race for a message.

Acknowledgement is split in two, and both come from the agent, never from the listener:

- **Receipt:** the agent confirms it has the message, at once and before acting.
- **Done:** the agent says it is done with the message, so a later session of its position is not handed it when it reports in. A receive from an earlier cursor still gives it, as it gives every delivery after the cursor, and since #417 records no handover of it. The ack says nothing of the work the message asked for: where that stands is kept in the system of record.

An agent sends both with its session token, through the CLI or the MCP server. A person has no session token and sends both under their verified identity, through the CLI or the web view. A person's receipt is always an explicit action: showing a message on a screen is not a receipt, because the control plane cannot witness reading. The listener acknowledges nothing. Handing over is recorded whenever the control plane gives a message to its recipient, by any path: a listener's receive call, the waiting mail report-in lists, a fetch, or a person's inbox in the CLI or the web view. Each path satisfies "handed over" in the delivery's lifecycle. Since #417 (26 Dec 2026) a handover is recorded only when it adds a fact: the first to a session, a generation of the position or a person, while the delivery is open. A message given again to a session already given it, or given at all once processed, is given as before and recorded no more (a returned delivery is given to its recipient no more); one given to a replacement session is recorded once for it. A handover shows only that something asked for the message, not that anyone has read it. The mailbox token the listener holds passes through the model's context, so it is short-lived, bound to one mailbox and receive-only.

## Repository guide

| Path | What it holds |
| --- | --- |
| [packages/core](../packages/core) | Every domain rule, with no knowledge of the platform |
| [packages/host-cloudflare](../packages/host-cloudflare) | The Cloudflare host |
| [packages/cli](../packages/cli) | The command line |
| [tools](../tools) | The check command and ripgrep, for development only |
| [enola-intent.yaml](../enola-intent.yaml) | Architecture rules checked by enola |
| [docs/session-kit.md](session-kit.md) | The session kit: the Claude Code hooks that make a session report in, arm its listener and stay present, and what a deployment sets for a cloud session |
| [AGENTS.md](../AGENTS.md) | Rules for people and agents changing this repository, with each package's own in an `AGENTS.md` in its folder. Use the Node version in `.nvmrc`, run `pnpm install`, then `pnpm check` |

## The rest of the design

Each large section of the design is a file of its own, under [design/](design/):

- [Delivery and wake](design/delivery-and-wake.md)
- [Report-in and the role charter](design/report-in-and-the-role-charter.md)
- [Standing invites](design/standing-invites.md)
- [Session descriptors and the directory](design/session-descriptors-and-the-directory.md)
- [Authority: an example policy](design/authority-an-example-policy.md)
- [Workspaces, topologies and positions](design/workspaces-topologies-and-positions.md)
- [Topology as code](design/topology-as-code.md)
- [Common workflows](design/common-workflows.md)
- [MCP tool surface](design/mcp-tool-surface.md)
- [Cloud session constraints](design/cloud-session-constraints.md)
- [The event log](design/the-event-log.md)
- [Coding style](design/coding-style.md)
- [Runtime and deployment](design/runtime-and-deployment.md)
- [Out of scope](design/out-of-scope.md)
- [Open questions](design/open-questions.md)
- [Prior art](design/prior-art.md)
- [Sources](design/sources.md)
