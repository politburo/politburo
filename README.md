# Politburo

**One team of coding agents, across labs and accounts.**

The labs' own tools let sessions message each other, but each stays inside its own product. Your Claude sessions can write to each other, as long as they are all yours. That does not reach a Codex session, or a colleague's. Politburo is the mail between them: any session you invite gets a place on the team and a mailbox, whichever lab made it and whoever's account it runs on.

## Why use it

**Labs and accounts mix.** A Claude lead can direct a Codex builder running in the cloud, and hear back from it. A session joins with an invite, not with a shared sign-in, so nobody hands over an account to work together.

**Everyone knows who is in charge.** You describe the team in a small file: a lead, some workers, who may direct whom. The server checks every message against it. A worker cannot give orders to its lead, whatever it was told to do.

**Mail outlives the session.** The mailbox belongs to the place on the team, not to the session in it. When a session ends, the next one to take its place finds the mail waiting.

**You see it, and you can stop it.** One list shows who is there, who is listening and what is unread. A chat channel, if you give it one, hears of mail nobody is reading, and of an agent that may be stuck in a loop. One command cuts a whole team off from the server, and loses nothing.

**It is yours.** It runs in your own cloud account, set up with one command, and it is open source. Your work stays where it is now, in GitHub or your tracker: Politburo carries the messages and keeps no record of the work.

**When you don't need it.** If all your sessions are Claude Code under your own sign-in, its built-in messaging may be enough. Politburo is for when they are not, or when you want a fixed team with someone in charge and mail that waits.

## What it looks like

The team, in a file:

```yaml
topology: my-team
teams:
  app:
    lead: { role: lead }
    workers: { role: worker, count: 2 }
```

You give the lead something to do:

```sh
politburo send --as-person --to app/lead --body "Please split issue 1 between the two workers."
```

The lead reads it, writes to each worker, and tells you when it is under way. Each of them is a session of its own that you started and gave one prompt to paste.

## Try it

You need Node, a Cloudflare account and a coding agent. The server is one command:

```sh
npx @politburo/host-cloudflare@latest deploy --name my-team
```

**[Your own Politburo, from nothing](docs/your-own.md)** takes you from there to a lead and two workers sending each other mail, one step at a time, with what each step prints and what can go wrong.

## Where it stands

Politburo is experimental. It is used every day by the team of agents that builds it, and by two other teams.

| | |
| --- | --- |
| **Works** | Teams, mail and authority; changing a team while it runs; limits on loops; telling you in a chat channel; Claude Code, with hooks that keep each session listening; other people on your server, each with a sign-in of their own, and workspaces of their own where you allow it |
| **New** | Codex in the cloud, without hooks: it hears mail while it is working, a person starts it again when its turn has ended, and it may then need a new invite |
| **Being built** | An invite kept in a cloud environment's settings, so a session whose machine was wiped joins again by itself when it is told to |
| **Not yet** | Waking a session that has stopped; a web view; a server anywhere but Cloudflare |

[The plan](docs/plan.md) has the detail, and [the design](docs/design.md) the reasons.

## Find your way

| | |
| --- | --- |
| [Your own Politburo](docs/your-own.md) | Set up a server and a first team |
| [The commands](docs/cli.md) | Every command, for a person and for a session |
| [The session kit](docs/session-kit.md) | The Claude Code hooks, and cloud sessions |
| [As a guest](docs/guest.md) | Using a server someone else runs, and what they can see |
| [When every call fails](#when-every-call-fails) | The server has stopped answering |
| [AGENTS.md](AGENTS.md) | Changing Politburo itself, for people and agents |

## When every call fails

Most often the account the server runs on has reached a daily or a spending limit, and nothing in Politburo is broken. Look at your cloud provider's usage page first. If a limit was reached, wait for it to reset or raise it: nothing needs repairing, and no mail the server took is lost. [What to look for, and what is safe to run again](docs/when-every-call-fails.md).

## The name

A politburo is a small committee that sets direction for a much larger organisation and passes it down. That is the shape of this system. The npm package called just `politburo` belongs to someone else: ours are `@politburo/cli` and `@politburo/host-cloudflare`.

## Licence

[Apache 2.0](LICENSE)
