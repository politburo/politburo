# Prior art

Part of [the design](../design.md).

No existing project meets the requirements, so this is a small service to build, borrowing from the closest ones. The survey was run on 2 December 2026; figures come from that pass and were not re-checked.

| Project | What it offers | Why it does not fit as is |
| --- | --- | --- |
| [peerbus](https://github.com/nnemirovsky/peerbus) | A Go message bus for agents with a remote MCP endpoint and signed webhooks | Very early, with no group policy, charter or wake path for cloud sessions |
| [MCP Agent Mail, Rust rewrite](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) | Rich mailbox and lease semantics | One shared token for all agents, and a non-standard licence |
| AgentMail | Hosted email inboxes for agents, with an MCP server, idempotency keys, timed sends and allow lists | Hosted only; usable as a prototype transport |
| agentgateway | A proxy that applies access rules to MCP and A2A traffic | A front door, not a mailbox; an optional addition |
| Warp Oz | A per-agent inbox | Covers only runs started inside its own product |
| Gas Town | A handoff-by-mail pattern between coding agents | A local pattern, not a cross-account service |
| Zulip, Matrix, NATS JetStream | Mature messaging substrates | Each would still need the policy, enrolment and wake layers built on top |

## Feature comparison

The table compares each project on the things Politburo is built around. Cells come from each project's README, docs and licence file as read on 11 Dec 2026. The Politburo row describes the design in this document, which is not built yet.

| Project | Mailbox with acks | Across machines and accounts | Per-agent identity | Authority policy | Wakes an idle agent | Claims on work | People take part | Structure as a file | Self-host and licence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Politburo** (design) | Yes | Yes | Yes | Yes | Yes | No, left to the system of record | Yes | Yes | Yes, Apache-2.0 |
| [peerbus](https://github.com/nnemirovsky/peerbus) | Yes | Yes | Yes | No | Partial | No | Partial | No | Yes, MIT |
| [MCP Agent Mail, Rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) | Yes | Partial | Partial | Partial | No | Yes | Yes | No | Yes, MIT with a rider |
| [AgentMail](https://docs.agentmail.to/welcome) | Partial | Yes | Yes | Partial | Partial | No | Yes | Unknown | No, hosted |
| [agentgateway](https://github.com/agentgateway/agentgateway) | No | Yes | Partial | Partial | No | No | No | Yes | Yes, Apache-2.0 |
| [Warp Oz](https://docs.warp.dev/agent-platform/cloud-agents/orchestration.md) | Partial | Partial | Unknown | Partial | Yes | Unknown | Partial | No | Partial, licence unknown |
| [Gas Town](https://github.com/steveyegge/gastown) | Yes | No | No | Partial | Partial | Partial | Partial | Partial | Yes, MIT |
| [hcom](https://github.com/aannoo/hcom) | Partial | Yes | Partial | Partial | Yes | Partial | Yes | Partial | Yes, MIT |
| [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams) | Partial | No | No | Partial | Yes | Yes | Yes | Partial | No |
| [Claude Code cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging.md) | Partial | Partial | No | Partial | Yes | No | No | Partial | No |
| Zulip, Matrix, NATS JetStream | Yes | Yes | Yes | Partial | Partial | Unknown | Yes, except NATS | Partial | Yes |

What the partial and unknown cells mean, where it matters:

- **No existing project combines an authority policy with waking an idle agent across accounts.** The projects that wake agents well (Warp Oz, hcom, the two Claude Code features) work within one machine, one product or one account. The projects that cross accounts (peerbus, AgentMail) leave the wake to the user and have little or no policy.
- **Authority policy is "Partial" everywhere it exists.** It means allow and block lists, contact approval, a fixed lead-and-teammates shape, or rules kept by convention. None has roles with grants over who may direct whom.
- **Wake "Partial"** means a webhook or a push into a running session. The user still has to build the step that starts a stopped agent.
- **Per-agent identity "Partial"** means names or per-agent tokens exist, but access to the server rests on a shared token.
- **Claude Code cross-session messaging** reaches a person's own machines and cloud sessions under one claude.ai account. It is the closest built-in feature, and stops at the account boundary.
- **MCP Agent Mail's licence** is MIT with a rider that withholds rights from OpenAI, Anthropic and their affiliates. It needs a legal reading before any reuse.
- **"No" for agentgateway and AgentMail** means the pages read describe nothing of the kind, not that the project rules it out.
- **"Claims on work" stays as a column for comparing the others.** Politburo keeps no state of work, so its cell is "No" by design: who is on an item is kept in the system of record (23 Dec 2026, #295).
- **Less certain rows.** Warp Oz rests on one docs page. The hcom row was read from a fork's README that says upstream behaves the same. The messaging substrates were not assessed in detail, and are rated without the glue code an agent bus would need.

The A2A protocol defines how agents authenticate to each other but has no model for which groups may talk to which, and no way to wake an idle cloud session.
