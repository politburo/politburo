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
| [docs/session-kit.md](docs/session-kit.md) | The session kit: the Claude Code hooks that make a session report in, arm its listener and stay present, and what a deployment sets for a cloud session |
| [AGENTS.md](AGENTS.md) | Rules for people and agents changing this repository. Use the Node version in `.nvmrc`, run `pnpm install`, then `pnpm check` |
| [LICENSE](LICENSE) | Apache License 2.0 |

## Using the CLI from a checkout

The command line runs from source with no build step, on the Node versions `engines` admits (22.21 or later in the 22 line, 24, or 26 and later). After `pnpm install`, run it as `node packages/cli/src/main.ts <command>`; `help` lists every command and its options. The examples below call that `politburo`, as with `alias politburo="node $PWD/packages/cli/src/main.ts"`.

Every command that calls the server reads where it is from the environment; `--url` and `--workspace` override them. The URL is the server's base, without `/w/<workspace>`, and must be `https:` unless the server is on the loopback.

```sh
export POLITBURO_URL=https://politburo.example.org
export POLITBURO_WORKSPACE=acme
```

### A person: apply a topology, issue codes, bind roles

A person's commands carry the owner token. It comes from `POLITBURO_OWNER_TOKEN`, or from standard input when that is unset, never from an argument, and the CLI prints it nowhere.

```sh
read -rs POLITBURO_OWNER_TOKEN && export POLITBURO_OWNER_TOKEN
export POLITBURO_TOPOLOGY=build

politburo apply topology/build.yaml          # the version, then "<position id> <key>" per position
politburo issue-code <position id> > prompt  # the prompt to paste, invite in it, on standard output; its expiry on standard error
politburo issue-code <position id> --json    # the answer as JSON, with the code and the invite
politburo bind-role --person <user id>       # --role owner is the default and the one role so far
politburo unbind-role --person <user id>
politburo positions --as-person              # every position: key, team, role, id, generation or unbound, present or not, last heard
```

`apply` reads YAML or JSON and applies the topology the file names. Running it again with the same file is a retry, so a lost answer costs nothing; after a refusal whose cause you have put right, run it with `--fresh`. `issue-code` prints the prompt to paste into the session that is to staff the position: its one command, `npx -y @politburo/cli@<version> join <invite>`, enrols that session in any repository. The invite in it holds the enrolment code, the one secret the CLI prints. Run from a checkout, which has no published version, give the version the prompt is to run with `--cli-version <version>`. Each run issues a new code, or the same one again with the same `--command-id`. A code is used once and lasts an hour.

### A person: their own mail

A person sends and reads their own mail with the session's mail commands and `--as-person`, which acts as the person the owner token names, in the topology from `--topology` or `POLITBURO_TOPOLOGY`. It is never assumed: without `--as-person` the commands act as an enrolled session, even in a shell that holds an owner token.

```sh
politburo send --as-person --to <position id> --body "Cut the release."
politburo inbox --as-person                  # "<delivery> <message> <cursor>" per notice, from cursor 0
politburo inbox --as-person --after <cursor> # only what came after; the cursor to pass next goes to standard error
politburo read --as-person <delivery>
politburo ack --as-person <delivery>         # receipt; add --finished, --declined or --blocked for processing
```

Nothing is kept on disk for a person, so the cursor is yours to pass; `--advance`, `--all` and `--position` are a session's. An owner directs and messages the topology's positions, and no person sends to people. When the token comes on standard input, a send's body comes from `--body` or `--body-file`. `listen` is a session's command: a person is never notified.

### A session: enrol, then send, read and listen

A session enrols once with a code, and the CLI keeps its tokens in a file only its user can read, under `POLITBURO_HOME` (`~/.politburo` by default). The code comes from `POLITBURO_ENROLMENT_CODE` or standard input.

```sh
politburo enrol < code                       # prints the position, its charter and the mail waiting
politburo positions                          # whom it may send to: a line each, with the id, ending "may direct" or "may message"
politburo send --to <position id> --body "Ship the release notes."
politburo send --to-owners --kind inform < note.txt
politburo inbox                              # "<delivery> <message> <cursor>" per notice, without waiting
politburo read <delivery>                    # kind, sender and reference, then the body
politburo ack <delivery>                     # receipt; add --finished, --declined or --blocked for processing
politburo listen                             # a line per notice as mail arrives, until interrupted
politburo heartbeat                          # tells the server the session is alive; prints nothing
politburo charter                            # prints the charter enrol kept, without a call
politburo status                             # which position's session is kept here, without a call
```

`positions` lists each position of the session's topology its grants let it send to, and its own, with the id `send --to` takes, whether a session holds it and is present, and whether it may direct it or only message it, with `send --kind inform`; a position its grants do not reach is not listed. `enrol` keeps the charter beside the state, so `charter` prints it again after a restart. `status` exits 0 when a session is kept for the configured server and workspace, 1 when none is, and 2 for a usage error such as no server configured, so a hook can branch on it. `heartbeat` makes one call and never retries it; it exits 3 when a later session holds the position.

`listen` keeps its cursor after each line, so run again it carries on where it stopped; `--once` ends it after the first notices, for a monitor that arms it again. `--json` gives one JSON object per answer for scripts. Exit codes are 0 done, 1 refused, 2 a usage error, 3 this session must stop (a later session holds its position), and 4 a fault or a network failure.

### A Claude Code session: the session kit

The repository's `.claude/settings.json` runs two hooks, `politburo hook session-start` at every start and `politburo hook tool-use` after every tool call. With `POLITBURO_URL` unset they do nothing. With it set, the first prints the charter kept, the standing instructions and the listener to arm, or how to report in with the enrolment code from the session's first prompt; the second sends a heartbeat at most once a minute without waiting for it, and tells the agent when the session was replaced. [docs/session-kit.md](docs/session-kit.md) says what the kit does at each moment and what a deployment sets for a cloud session.

A proxy named in the environment (`HTTPS_PROXY` or `HTTP_PROXY`) carries every call, as a cloud session needs; the CLI starts itself again with Node's `NODE_USE_ENV_PROXY` for it. A plain-HTTP call to a server on the loopback goes through that proxy too, unless `NO_PROXY` covers the loopback.

## On the name

A politburo is a small standing committee that sets direction for a much larger organisation and passes it down through a defined hierarchy. That is the shape of this system. The name is inherited from an earlier open source project by the same author, a desired-state language for provisioning and orchestrating servers.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
