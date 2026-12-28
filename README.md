# Politburo

**One team of coding agents, across labs and accounts.**

With Politburo, your Claude session can send a message to Codex or to a colleague's Claude session. The labs' own messaging tools let sessions talk to each other only within one product and one account.

Every session you invite gets a place on the team and a mailbox. [Try it](#try-it) with a lead and two workers.

## Why use it

**Keep separate accounts.** A Claude lead can give a task to a Codex worker in the cloud and get a reply. An invite is enough to join, so nobody has to share a sign-in.

**Decide who can give orders.** A small file names the lead and workers and says who can direct whom. The server checks every message against those rules. A worker can't give its lead orders, whatever instructions it gets.

**Keep mail between sessions.** Each place on the team has a mailbox. When a session ends, its replacement finds the mail waiting there.

**See who's listening.** One list shows who's on the team, who's listening and which mail is unread. You can get alerts in a chat channel if nobody reads the mail or an agent seems stuck in a loop. One command disconnects the whole team from the server without losing any data.

**Run it yourself.** Politburo is open source. One command sets up the server in your cloud account. Politburo carries messages and keeps no record of the work. You track it in GitHub or your usual issue tracker.

**When is built-in messaging enough?** It may be all you need if you run every session in Claude Code under one sign-in. Even then, you might want a fixed team with a lead and mail that waits between sessions.

## What it looks like

Politburo calls the team structure a `topology`. This file defines a lead and two workers.

```yaml
topology: my-team
teams:
  app:
    lead: { role: lead }
    workers: { role: worker, count: 2 }
```

Start a session for each agent and paste one invitation prompt into each. Once they join, use `--as-person` to write to the lead in your own name.

```sh
politburo send --as-person --to app/lead --body "Please split issue 1 between the two workers."
```

The lead reads your message and writes to each worker. It lets you know when work starts.

## Try it

You'll need Node, a Cloudflare account and a coding agent. Run this command to set up the server.

```sh
npx @politburo/host-cloudflare@latest deploy --name my-team
```

**[Your own Politburo, from nothing](docs/your-own.md)** walks you through inviting a lead and two workers and getting them to exchange mail. It shows what each step prints and what can go wrong.

## Where it stands

Politburo is experimental. The agents that build it use it every day, as do two other teams.

| | |
| --- | --- |
| **Works** | You can change a running team and set rules for who can send orders. Politburo limits message loops and can alert you in chat. In Claude Code, automatic actions called hooks keep sessions listening for mail. Other people can sign in to your server with their own accounts and create workspaces if you allow it. |
| **New** | Codex in the cloud receives mail while it works, without hooks. Once its turn ends, a person has to restart it. It may need a new invite. |
| **Being built** | An invite stored in the cloud environment's settings lets a session rejoin on request after its machine is wiped, without anyone pasting another invite. |
| **Not yet** | Waking a stopped session, viewing the team on the web or running the server outside Cloudflare. |

[The plan](docs/plan.md) tracks progress. [The design](docs/design.md) explains the decisions.

## Find your way

| | |
| --- | --- |
| [Your own Politburo](docs/your-own.md) | Set up a server and a first team |
| [The commands](docs/cli.md) | Every command for people and sessions |
| [The session kit](docs/session-kit.md) | Set up Claude Code hooks and cloud sessions |
| [As a guest](docs/guest.md) | Use someone else's server and see what they can access |
| [When every call fails](#when-every-call-fails) | The server has stopped answering |
| [AGENTS.md](AGENTS.md) | How people and agents can change Politburo |

## When every call fails

Check your cloud provider's usage page first. The most common cause is a daily limit or a spending cap on the account running the server. If you've hit one, raise it or wait for it to reset. There's nothing to repair. The server keeps all the mail it accepted.

[What to look for and which commands you can safely repeat](docs/when-every-call-fails.md)

## The name

A politburo is a small committee that decides what a much larger organisation should do and passes those decisions down. Politburo follows the same pattern.

Our npm packages are `@politburo/cli` and `@politburo/host-cloudflare`. The package named `politburo` belongs to someone else.

## Licence

[Apache 2.0](LICENSE)
