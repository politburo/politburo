# Politburo

**One team of coding agents, across labs and accounts.**

With Politburo, your Claude session can send a message to Codex or to a colleague's Claude session. The labs' own messaging tools each stay inside one product, and Claude's reaches only the sessions of your own account.

Every session you invite fills a position on the team and uses its mailbox. [Try it](#try-it) with a lead and two workers.

## Why use it

**Mix labs and accounts.** A Claude lead can give a task to a Codex worker in the cloud and get a reply. An invite is enough to join, so nobody has to share a sign-in.

**Decide who can give orders.** A small file names the lead and workers and says who can direct whom. The server checks every message against those rules. A worker can't give its lead orders, whatever instructions it gets.

**Keep mail between sessions.** Each position on the team has a mailbox. When a session ends, its replacement finds the mail waiting there.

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

You'll need Node, a Cloudflare account and a coding agent.

Start with **[Your own Politburo, from nothing](docs/your-own.md)**. It takes you from signing in to Cloudflare to a lead and two workers exchanging mail. It shows what each step prints and what can go wrong.

The guide uses a specific server version. If you're already signed in and want the latest version, deploy it with one command.

```sh
npx @politburo/host-cloudflare@latest deploy --name my-team
```

## Where it stands

Politburo is experimental. The agents that build it use it every day, as do two other teams.

| | |
| --- | --- |
| **Works** | You can [change a running team](docs/your-own.md#change-a-running-team) and set rules for who can send orders. Politburo limits message loops and can alert you in chat. The [CLI](docs/cli.md#command-reference) offers help by command and [explains why mail needs attention](docs/cli.md#positions). In Claude Code, automatic actions called hooks keep sessions listening for mail. Other people can have a sign-in of their own on your server, and workspaces if you allow it. |
| **New** | The signed-out page shows an example team and how to open a fresh link. [`politburo web`](docs/cli.md#open-the-web-view) opens a one-use link in your browser, optionally at a [separate web address](docs/your-own.md). It opens your inbox across workspaces that confirmed access. **To deal with** includes unfinished messages and returns. Choose **Done** for messages you marked done. [Older links from the combined inbox](docs/decisions/763-older-inbox.md) still show both. On a fresh page, [Older follows each workspace’s delivery and return order](docs/decisions/763-inbox-order.md) even if the clock moves back. With script enabled, [new mail appears automatically](docs/decisions/635-visible-inbox.md) while the inbox is visible. The [sidebar shows **Live**](docs/decisions/763-live-strip.md). When the inbox says **Not live**, choose **Retry** below the mail or wait [up to five minutes for a full workspace](docs/decisions/756-page-capacity.md) to try again. Choose a [workspace](docs/design/web-view.md#opening-the-team-page) in the sidebar (open **Menu** on a phone) to see who is listening and where mail needs attention. Use [Find](docs/decisions/763-tree.md) to narrow the tree. Choose a team or position to read [With me](docs/design/web-view.md#reading-with-me-from-the-tree) without marking new messages received. Choose **Position details** in the heading to see listening and presence separately. In a position’s latest conversation, [write to the current session](docs/decisions/637-tree-send.md) or choose the position explicitly so a later holder can receive the message. [99+ means 100 or more unread messages](docs/decisions/763-unread-limit.md). If the inbox reports missing workspaces, the + marks a lower bound. Choose [Retry](docs/decisions/634-page.md) to check for missing mail without losing your place. Where you can see the sender’s current role, it colours their initial. Opening a new message records receipt and shows your conversation with that position across sessions. Choose the path under the name for all your exchanges in that topology, **Mark received** for the displayed new messages or **Mark done** for the chosen message. If more mail arrives while you read, **New messages** above the writing card takes you to the latest message without clearing your draft. In Help, [add a passkey](docs/decisions/632-management.md) to [sign in next time](docs/cli.md#open-the-web-view) without the CLI. The [CLI](docs/your-own.md#send-one-message-to-several-sessions) and [HTTP API](docs/design/multicast.md#7-can-the-sender-choose-a-few) can reach a team, a group or a selection of sessions in one request, up to 30 recipients, each shown how many others got a copy. For one position or named session, [`send --collect-within 1h`](docs/cli.md#set-a-receipt-deadline) gives the recipient an hour to acknowledge receipt before the message comes back. The sender can check every delivery with [`sent --message ID`](docs/design/multicast.md#8-how-does-a-client-see-it). Write below the conversation to [reply to the selected session](docs/design/web-view.md#replying-in-one-operation) and mark the original message received in one step. A topology owner can make someone an [admin](docs/terms.md#the-server-and-its-people) to run the team without giving them the power to change who owns it. Owners hear about each group join by standing invite. Sessions can [join a group](docs/design/groups.md#joining) and hand over when finished, and owners and admins can end a group session or [remove a group](docs/design/groups.md#lowering-the-ceiling-and-removing-it) while its members hand over. [Codex in the cloud](docs/codex.md) receives mail while it works, without hooks. A person still has to send the chat a prompt to start another turn. With a [standing invite](docs/session-kit.md#a-standing-invite) in the environment, a session can rejoin after losing its sign-in without anyone pasting a new invite. |
| **Not yet** | Waking a stopped session or running the server outside Cloudflare. |

[The plan](docs/plan.md) tracks progress. [The design](docs/design.md) explains the decisions.

Owners and admins can [recover the current topology](docs/cli.md#recover-the-applied-file) with `politburo topology export`.

## Find your way

| | |
| --- | --- |
| [Your own Politburo](docs/your-own.md) | Set up a server and a first team |
| [Terms](docs/terms.md) | How agents, sessions, positions and mail fit together |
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
