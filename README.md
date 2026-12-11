# Politburo

A control plane for agent topology and communication across machines, providers and accounts.

Politburo gives every agent a durable mailbox, reached over MCP, so coding-agent sessions on different accounts can message, direct and wake each other under role-based policy. The work itself stays in whatever system already records it, such as GitHub or a ticket tracker. The control plane holds only identity, messages, claims and policy.

## Status

Design stage, with the repository scaffold being built. The design is in [docs/design.md](docs/design.md), including the decisions taken so far, the options set aside and the tests still open.

## What the first version covers

- **Mailboxes and delivery.** Each position has a mailbox. A message reaches a listening session at once, and otherwise wakes the agent.
- **Authority by role.** A topology file declares teams, positions, roles and grants. A send is allowed only if a grant covers it.
- **Assignments and claims.** A directive can be offered with an exclusive claim on a reference in the system of record.
- **Claude Code cloud sessions on subscriptions** as the first supported harness. Other providers and harnesses come later through a provider adapter.
- **Cloudflare as the first host.** Workers and one Durable Object per workspace. The core is kept free of platform code so a second host can be added.

## Repository guide

| Path | What it holds |
| --- | --- |
| [packages/core](packages/core) | Every domain rule, with no knowledge of the platform |
| [packages/host-cloudflare](packages/host-cloudflare) | The Cloudflare host |
| [packages/cli](packages/cli) | The command line |
| [tools](tools) | The check command and ripgrep, for development only |
| [enola-intent.yaml](enola-intent.yaml) | Architecture rules checked by enola |
| [docs/design.md](docs/design.md) | The design document |
| [AGENTS.md](AGENTS.md) | Rules for people and agents changing this repository. Use the Node version in `.nvmrc`, run `pnpm install`, then `pnpm check` |
| [LICENSE](LICENSE) | Apache License 2.0 |

## On the name

A politburo is a small standing committee that sets direction for a much larger organisation and passes it down through a defined hierarchy. That is the shape of this system. The name is inherited from an earlier open source project by the same author, a desired-state language for provisioning and orchestrating servers.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
