# Politburo

A control plane for agent topology and communication across machines, providers and accounts.

Politburo gives every agent a durable mailbox, so coding-agent sessions on different accounts can message and direct each other under role-based policy. Sessions reach it today through a command-line client; tools over MCP and waking a session that has stopped are planned. The work itself stays in whatever system already records it, such as GitHub or a ticket tracker. The control plane holds only identity, mail, topology and policy, never the state of work ([#295](https://github.com/politburo/politburo/issues/295)). Who has a piece of work, and how it stands, is kept in the system of record.

To run a Politburo of your own, with a lead and two workers in your own repository, follow [docs/your-own.md](docs/your-own.md) from the top.

## Status

Experimental. The numbers below are the work packages of [docs/plan.md](docs/plan.md#work-packages), each linked to its issue; the design is in [docs/design.md](docs/design.md), with the decisions taken so far, the options set aside and the tests still open.

**Works today.** Mail with authority between sessions, shown between cloud sessions on two accounts on 19 Dec 2026.

- **Topology, positions and authority** ([2](https://github.com/politburo/politburo/issues/4), [3](https://github.com/politburo/politburo/issues/5), [4](https://github.com/politburo/politburo/issues/6)). An owner applies a topology file; a session reports in to a position and gets its charter; every send is checked against the grants.
- **Mail** ([5](https://github.com/politburo/politburo/issues/7)). Send, receive with a wait, read, and ack receipt and done, for sessions and for people; mail for one session alone, which goes back to its sender if that session ends before it is done with it ([#360](https://github.com/politburo/politburo/issues/360)); and an owner sees which positions have mail waiting with nobody listening ([#309](https://github.com/politburo/politburo/issues/309)). The work itself stays in the system of record ([#295](https://github.com/politburo/politburo/issues/295)).
- **The HTTP API, the Cloudflare host and the CLI** ([6](https://github.com/politburo/politburo/issues/8), [7](https://github.com/politburo/politburo/issues/9), [8](https://github.com/politburo/politburo/issues/10)), with [When every call fails](#when-every-call-fails) for an outage ([#222](https://github.com/politburo/politburo/issues/222)).
- **Fewer steps for each message** ([#348](https://github.com/politburo/politburo/issues/348)). A session reading mail sees the sender's position by its key, and a command's arguments take that key, such as `app/workers-1`, as well as the id, and most lines a session or a person reads name a position by its key first, with its id beside it ([#374](https://github.com/politburo/politburo/issues/374)); `read --ack` reads a message and acks its receipt in one command, a listener stays up, and `sent` lists what a session sent, each recipient by its key and each delivery's state in words, with `--not-acked` for what still waits for a receipt, so a sender that can use it needs no reply that says only that a message arrived.
- **The session kit** ([9](https://github.com/politburo/politburo/issues/11)). Hooks that make a Claude Code session report in, keep its listener armed, send a heartbeat and say who is present.
- **Joining from any repository** ([17](https://github.com/politburo/politburo/issues/138)). One pasted invite and `join`, role invites, `init` for another repository's hooks, with allow rules for a session's own commands where the repository pins the CLI exactly at 0.9.0 or later, shown in auto mode by a recorded run at 0.15.0 ([#288](https://github.com/politburo/politburo/issues/288)), or for plain `politburo` with `--allow-bare` ([#354](https://github.com/politburo/politburo/issues/354)), and the CLI on npm as `@politburo/cli`, shown by recorded runs ([#144](https://github.com/politburo/politburo/issues/144)).
- **Applying a topology over a running one** ([13](https://github.com/politburo/politburo/issues/15)). `plan` shows every change, and an apply may add, change or remove positions. A removed position drains until its session hands over, an owner ends it or the limit `apply --drain-within` gave it passes, which its session is told with the time left ([#362](https://github.com/politburo/politburo/issues/362)), or is cut off at once, and its uncollected mail goes back to its senders when it ends; cutting a session off does not stop its process.

**In progress.**

- **Your own Politburo, from nothing** ([#370](https://github.com/politburo/politburo/issues/370)): [docs/your-own.md](docs/your-own.md), one page from a Cloudflare account to a lead and two workers sending mail. Every command on it after the deploy has been run in order against the local host by someone who did not write it, and runs so in a test that fails when the page or a message it shows changes ([#378](https://github.com/politburo/politburo/issues/378)); the deploy itself is still to be followed on a deployment made for it.
- **People beyond the deployment's owner** ([#420](https://github.com/politburo/politburo/issues/420), part of [14](https://github.com/politburo/politburo/issues/16)): its design was approved on 26 Dec 2026: the deployment's owner adds a person, who gets a token of their own and may make workspaces where the deployment's owner allows them to, up to a number they set, and removing them closes the workspaces they made where nobody else who can sign in owns a topology, and gives any other topology left without an owner to the deployment's owner. So far the core has the rule that in a workspace already open only its maker may start a new topology, which no host applies yet, and a deployment's configuration declares the directory of its people, which holds nothing yet. A deployment set up before it works as it did, and the smoke run tells its owner what to add. Person tokens and `person add` come next.
- **A server of your own without a checkout** ([#375](https://github.com/politburo/politburo/issues/375)): the host as an npm package, `@politburo/host-cloudflare`, whose `deploy` command deploys the Worker and sets both secrets, and with `--tell-webhook-file` the chat webhook that tells a person of mail nobody has asked for. The command, the package's readme and its publish workflow are built; no version is published yet, so the guide below still deploys from a checkout.
- **Wake** ([12](https://github.com/politburo/politburo/issues/14)): a time limit on collecting a message ([#297](https://github.com/politburo/politburo/issues/297)), and telling a person, through a chat webhook a deployment may set, of a position whose mail nobody has asked for in 15 minutes.

**Next.** Changing a position's role in a running topology ([#329](https://github.com/politburo/politburo/issues/329)), tools over MCP ([10](https://github.com/politburo/politburo/issues/12)), a web view with sign-in once people beyond the deployment's owner can sign in ([14](https://github.com/politburo/politburo/issues/16)), a directory of sessions ([15](https://github.com/politburo/politburo/issues/17)), and search, timed delivery and bridges ([16](https://github.com/politburo/politburo/issues/18)). Assignments and claims ([11](https://github.com/politburo/politburo/issues/13)) were dropped on 23 Dec 2026 ([#295](https://github.com/politburo/politburo/issues/295)).

## What the first version covers

- **Mailboxes and delivery.** Each position has a mailbox, and a message reaches a listening session at once. Waking an agent that is not listening comes with wake (12); until then a person restarts a session whose listener has stopped.
- **Authority by role.** A topology file declares teams, positions, roles and grants. A send is allowed only if a grant covers it.
- **Work stays in the system of record.** A lead gives out a work item there and names it in a directive; the system of record shows who has it and where it stands. Assignments and claims (11) were dropped on 23 Dec 2026 ([#295](https://github.com/politburo/politburo/issues/295)).
- **Claude Code cloud sessions on subscriptions** as the first supported harness, through the CLI and the session kit. Other providers and harnesses come later through a provider adapter.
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

## Joining from any repository

A session in any repository, with nothing of Politburo committed there, joins with the published CLI. An owner runs `politburo issue-code <position id>` (or `--team <team> --role <role>` for a role invite) and pastes what it prints into the session, whose one command is:

```sh
npx -y @politburo/cli@<version> join - <<'INVITE'
<invite>
INVITE
```

The invite goes on standard input, never as an argument, since npm writes the command line it runs into its debug log, under the npm cache's `_logs`, and an invite given there would stay in that file.

The invite carries the server, workspace, topology and enrolment code, so the session needs no settings first; its network must allow the server and the npm registry. `join` reports in, keeps the session's state in its home and prints its position, the listener to arm, the standing instructions and the charter; `join --again --position <position id>` prints them again without a call, or, while a listener for the position still runs on that machine, whether or not a session is bound to it, `join --again --take-from-session-at-work --position <position id>` does, for the session whose own listener that is or on its person's word. For the session kit's hooks in that repository, a person runs `npx -y @politburo/cli@<version> init --write` there and commits the `.claude/settings.json` it writes, in the folder the session runs in, since a harness runs that folder's hooks (`init --here --write` where that folder is no repository's top); `status` then says whether the position is bound to a session; to move to a later version, `init --replace --write` with that version puts its hooks in place of the ones `init` wrote. The published package's own readme is [packages/cli/README.md](packages/cli/README.md).

To have the CLI as plain `politburo`, install it with `npm install -g @politburo/cli@<version>`; the commands the session kit prints then name plain `politburo` only where the kit can tell that this very copy, or an install of the same version, is the one the shell would run, and `npx` wherever it can't; [the design's decisions](docs/design.md#decisions) give the cases. A folder with its own copy at that version keeps `./node_modules/.bin/politburo`, and `issue-code`'s prompt keeps `npx` for a session that may have nothing installed. `npx`, as above, is the way that installs nothing. The unscoped npm package `politburo` is someone else's and has nothing to do with this project: never install it. `init --allow-bare --write` also allows a session's commands run as plain `politburo`; those rules name no version and trust whatever `politburo` comes first on the `PATH`, and the hooks it writes still run `npx` at the pinned version ([#354](https://github.com/politburo/politburo/issues/354)).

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
politburo positions --as-person              # every position: key, team, role, id, generation or unbound, draining or retired, present or not, last heard, unread mail, last ask for mail, listening, a mark on mail no listener reads
politburo positions --as-person --waiting    # only the positions whose mail waited with nobody listening, and, once listed for about 15 minutes, until a listener asks, a new session takes the position or it retires, read or not, each saying what to do; ends 1 on a server that does not report it
politburo end-drain --position <position id> # retires a draining position whose session is not there to hand over
```

`apply` reads YAML or JSON and applies the topology the file names. Over a topology already applied, pass its version with `--base-version`: an apply over a running workspace may add positions, keeping every existing position, its id, its session and its mail, and change the teams, the memberships and the roles with their grants; it may also remove positions, so a count may drop. A position no session holds is retired in the same apply and the mail no session collected goes back to its senders. One a session holds is left to drain, its session handing its mail over before it hands over; give `--terminate <key>` for each key whose session is to be cut off at once instead, or `--terminate-removed` for every key the file removes, and the mail it has not collected goes back too. Terminating cuts the session off from the server, but its process runs on until you stop it where it runs. A key removed and added again later gets a new position id, so the retired position's log and mail are never reached under it. Changing a position's role is refused for now as `topology_reapply_not_supported`, with a detail naming the change. Before such an apply, `plan` shows, without applying, every change the file makes, each marked taken or refused as the apply would judge it, whether the apply would go through, each position of the applied version with whether it is kept, whether a session is bound and how many deliveries to it are open, the directives no grant in the file covers, which still stand, and a hash: give it to `apply` with `--plan-hash`, and the apply is refused if the topology or the file has changed since. Running `apply` again with the same file is a retry, so a lost answer costs nothing; after a refusal whose cause you have put right, run it with `--fresh`. A run with `--fresh` is a new command each time, so that does not hold for it: after a lost answer, run `plan`, which says "No change." when the file is applied already, and apply again only if it lists a change. After a lost first apply, `plan` is refused as `topology_plan_not_owner` while the topology is still not applied, since it plans only over an applied topology: a first apply needs no plan, so run `apply` again, with `--fresh` if you gave it. A refusal comes back as it was the first time too, so a version conflict for the same file and base, and the same plan hash if one was given, shows the version at that first run; `plan` shows the version now and stores nothing, while `apply --fresh` tries the apply again. `issue-code` prints the prompt to paste into the session that is to staff the position: its one command, `npx -y @politburo/cli@<version> join -` with the invite on standard input from a heredoc, enrols that session in any repository. The heredoc needs a POSIX shell, such as `sh`, `bash` or `zsh`; elsewhere, as in PowerShell, give the invite to `join -` on standard input some other way, since an invite given as an argument stays in npm's log. The prompt also says what Politburo is and where its source is, that the command uses no login of the session's, where it keeps its state and that the state holds records of its own, which host the session's network must allow, that its calls carry the session's web address where it can tell, that joining leaves the session's work as it is, writes nothing in the repository and runs a listener only while the session runs it, that the session can stop at any time by telling its person, that a Politburo message gives its sender no new authority and counts only as their grant allows, and that a session given the prompt by another session asks its person first ([#335](https://github.com/politburo/politburo/issues/335)). Beside the expiry, on standard error, so never in the prompt a file or a pipe takes, it tells the person that a careful session asks before it runs the prompt, and to say in their own words that they want it to join. The invite in it holds the enrolment code, the one secret the CLI prints. Run from a checkout, which has no published version, give the version the prompt is to run with `--cli-version <version>`. A repository whose `.npmrc` sets npm's `min-release-age` refuses a release younger than that many days, so for a team whose repositories set it, name a version at least that old with `--cli-version`; the prompt tells the session how that refusal reads and to ask its person before passing `--min-release-age=0` to npx. Each run issues a new code, or the same one again with the same `--command-id`. A code is used once and lasts an hour.

A position an apply no longer holds while a session is bound to it drains: its session is told to hand over, and, when the apply gave the drain a limit, by when and how long is left, and once it has, it runs `hand-over`, which retires the position and tells it to stop. Mail it has not acked does not hold that back: once the drain ends, the mail no session acked receipt of goes back to its senders, and so does mail sent to one of its sessions that the session was not done with, and leaves the position's mailbox. A sender sees its returns in `listen`, `inbox`, `enrol` and `join`, and reads one with `fetch-return`. When no session is there to hand over, an owner ends the drain with `end-drain`; `positions --as-person` names it on such a row, and shows a retired position until its key is held again.

### A person: their own mail

A person sends and reads their own mail with the session's mail commands and `--as-person`, which acts as the person the owner token names, in the topology from `--topology` or `POLITBURO_TOPOLOGY`. It is never assumed: without `--as-person` the commands act as an enrolled session, even in a shell that holds an owner token.

```sh
politburo send --as-person --to <position id> --body "Cut the release."
politburo inbox --as-person                  # "<delivery> <message> <cursor>" per notice, from cursor 0
politburo inbox --as-person --after <cursor> # only what came after; the cursor to pass next goes to standard error
politburo read --as-person <delivery>
politburo ack --as-person <delivery>         # receipt; add --done once you are done with it
```

Nothing is kept on disk for a person, so the cursor is yours to pass; `--advance`, `--all` and `--position` are a session's. An owner directs and messages the topology's positions, and no person sends to people. When the token comes on standard input, a send's body comes from `--body` or `--body-file`. `listen` is a session's command: a person is never notified.

### A session: enrol, then send, read and listen

A session enrols once with a code, and the CLI keeps its tokens in a file only its user can read, under `POLITBURO_HOME` (`~/.politburo` by default). The code comes from `POLITBURO_ENROLMENT_CODE` or standard input.

```sh
politburo enrol < code                       # prints the position, its charter and the mail waiting
politburo positions                          # whom it may send to: a line each, with the id, ending "may direct" or "may message"
politburo send --to <position id> --body "Ship the release notes."
politburo send --to-owners --kind inform < note.txt
politburo inbox                              # "<delivery> <message> <cursor>" per notice, without waiting; one line on standard error when none
politburo read <delivery> --ack              # kind, sender (its key, too) and reference, then the body; then acks receipt
politburo ack <delivery> --done              # once you are done with it; plain ack acks receipt of a message read without --ack
politburo listen                             # a line per notice as mail arrives, until interrupted
politburo heartbeat                          # tells the server the session is alive; prints nothing
politburo charter                            # prints the charter kept by enrol or fetch-charter, without a call
politburo fetch-charter                      # asks the server for the session's charter now, keeps it and prints it
politburo status                             # which position's session is kept here, without a call
politburo hand-over                          # once a draining session has handed its work over: retires its position
```

`positions` lists each position of the session's topology its grants let it send to, and its own, with the id `send --to` takes, whether a session holds it and is present, and whether it may direct it or only message it, with `send --kind inform`; a position its grants do not reach is not listed. `enrol` keeps the charter beside the state, so `charter` prints it again after a restart. `status` exits 0 when a session is kept for the configured server and workspace and told no stop, 1 when none is, 2 for a usage error such as no server configured, and 3 when the session kept was told to stop, which it says first, so a hook can branch on it. `heartbeat` makes one call and never retries it; it exits 3 when a later session holds the position, or an apply or the end of its drain retired it.

`politburo <command> --help`, or `-h`, prints what that command takes, made from the options it parses; `politburo help` prints every command. `listen` keeps its cursor after each line, so run again it carries on where it stopped; `--once` ends it after the first notices; the session kit arms plain `listen` under a monitor, which ends it with a signal, and arms it again then. `--json` gives one JSON object per answer for scripts. Exit codes are 0 done, 1 refused, 2 a usage error, 3 this session must stop (a later session holds its position, or an apply or the end of its drain retired it), and 4 a fault or a network failure.

### A Claude Code session: the session kit

The repository's `.claude/settings.json` runs three hooks, `politburo hook session-start` at every start, `politburo hook tool-use` after every tool call and `politburo hook prompt-submit` at each prompt. With `POLITBURO_URL` unset they do nothing. With it set, the first prints the charter kept, the standing instructions and the listener to arm, or how to report in with the invite or the enrolment code from the session's first prompt; the second sends a heartbeat at most once a minute without waiting for it, and tells the agent when the session was replaced, its position retired, or its listener has stopped or has not been heard from when it said it would be; the third tells only that the listener has stopped or has not been heard from, in one short line at a prompt, and nothing else. [docs/session-kit.md](docs/session-kit.md) says what the kit does at each moment and what a deployment sets for a cloud session.

A proxy named in the environment (`HTTPS_PROXY` or `HTTP_PROXY`) carries every call, as a cloud session needs; the CLI starts itself again with Node's `NODE_USE_ENV_PROXY` for it. A plain-HTTP call to a server on the loopback goes through that proxy too, unless `NO_PROXY` covers the loopback.

## When every call fails

A host can stop answering for hours while nothing in Politburo is broken: a platform it runs on may refuse every request once an account reaches a daily or spending limit. A client cannot tell that from a bug, and no platform yet marks its refusal in a way the host can read, so the host says no more than it knows ([#222](https://github.com/politburo/politburo/issues/222)). This section is for the person who runs the host.

**What a person sees.** Calls fail the same way, reads as well as writes: the CLI prints `the server failed: the server answered 500 fault`, or says the server is restarting (`host_unavailable`) for far longer than a restart takes, or, where the platform answers before the host runs at all, that `the server answered <status> with a body that is not JSON` or `with no error this command reads`. A listener keeps asking, no mail moves, and sessions carry on with what they had. Once every call a listener made has failed for ten minutes, counted as the time those calls ran and the time it waited between them, so a machine that slept is not taken for an outage, it prints one line, `server failing:`, which points here, and asks every five minutes rather than every minute, until the server answers, when it prints `server answering:` and asks as before; a listener run with `--once` under a monitor that ends it after a time starts its count again when it is armed again, and may say nothing when the server is back. A listener whose every failed receive ran for about the same time, well short of the wait it asked for, may have its held receives cut by something on the way, such as a proxy with a shorter idle timeout, while the host answers: give `listen` a shorter `--wait`, or set `POLITBURO_LISTEN_WAIT` in the environment the session starts with, which holds each time the listener is armed again, as a `--wait` typed once does not; a `--wait` given on the command wins over it. A person's command, such as `apply` or `send --as-person`, ends the line for a fault with a pointer here, since the person who runs it is likely the one who runs the host; a session's commands leave it out, and so does a network failure, where no host answered. A limit ends on the platform's own schedule, so this can last until a daily allowance comes back, which may be the next day.

**Where to look.** The host's own log, which the platform keeps only where the deployment turns log keeping on; read it where the platform shows a deployment's logs. Every fault line the Politburo host writes is logged as an error, begins `Politburo: a fault in` and ends with a pointer to this section, whatever the fault, since the host cannot tell the cause. The line for a call it answered as restarting, which a platform's refusal marked as passing would give on every call, ends with the same pointer, but it begins `Politburo: a notice from the Worker:` and is logged as information, not as an error, so a search for the fault line's beginning or a filter for errors leaves it out. Between the beginning and the pointer are the error's name, message and any marks the platform put on it, and on a fault line its stack, then the same of the error it wraps, its `cause`, up to four deep: the platform's own words for a limit, where it gives any, are in the message, or in a cause's where the host wrapped the platform's error. Then the account's usage and limits in the platform's own dashboard, which says whether a limit was reached and when it resets. Where the platform answered before the host ran, the log holds nothing for those calls, and the dashboard is the place to look.

**What to do.** If a limit was reached, wait for it to reset or raise it; nothing needs repairing, and calls are answered again as soon as the platform serves them. Meanwhile, a command run again with the same command id is answered with what the server stored, so `apply` without `--fresh`, `enrol`, `join`, and `issue-code` with the same `--command-id` are safe to run again; `send` takes a new id each run, so running it again may send a second copy of a message already stored. If no limit was reached, read the message for the name of one of the deployment's own settings: the host throws when a secret or setting it needs is missing or does not read, and the message names it, so the fix is in the deployment. Otherwise the fault is a bug: open an issue with the fault line's error name, message, marks and stack, and those of each cause, which hold no credential, and never the request or the stored log event whole, which may carry the request's URL. A fault line may name the deployment's topology, its teams and its positions, and a stored line or `wrangler tail`'s output may carry the request's URL, with the deployment's domain and the workspace's name, so check it before sharing it publicly.

**On the first host, Cloudflare.** Of the free plan's daily allowances, running time is the nearer limit: one workspace with a listener all day uses most of it, and two pass it. Rows ran out first for one deployment on 22 Dec 2026, before a listener wrote as little as it does now. [The page for a team of your own](docs/your-own.md#what-you-need-and-what-it-costs) works out the sum. Once an account has written its allowance of rows, its Durable Objects cannot start until 00:00 UTC (what meeting the running time does was not seen, so check the pricing page), so a call that needs a Durable Object to start fails, a read as well as a write (the pricing page does not say what an object already running does), and the Worker logs each as a fault in the Worker, or, should the platform mark that refusal as one to try again, as a notice that it answered 503. A spending limit refuses the object's requests and statements with the message `Exceeded the account's spending cap for Durable Objects.` until it is raised or the billing period ends. Past the free plan's daily requests the platform answers with an error page of its own (error 1027) and the Worker never runs, so its log holds nothing for those calls; the CLI reads the page as a fault, saying the server answered with a body that is not JSON or, where the platform answers it in JSON, with no error this command reads. The account's usage is under Workers and Durable Objects in the dashboard. The Worker's log is its Workers Logs, under the Worker in the dashboard, which keep lines only when the deployment's configuration sets `observability` on, as the example deployment file does, with invocation logs off so the platform keeps no invocation log, its own record of each call's URL and headers (the platform's API reference gives a stored log line a field for its request's URL, which holds the deployment's domain and the workspace's name, so take it that a line may carry both); `wrangler tail` shows lines live, as they are written, and keeps none, with each call's URL beside them, so check what it printed before sharing it as well. Without Workers Logs on, the lines of a night's outage are gone by morning, and with them on the platform keeps lines for 7 days at most, within a daily allowance of log volume, so look soon after an outage. [The host's README](packages/host-cloudflare/README.md#the-platforms-daily-limits) says what each kind of call writes and how to size the allowance.

## On the name

A politburo is a small standing committee that sets direction for a much larger organisation and passes it down through a defined hierarchy. That is the shape of this system. The name is inherited from an earlier open source project by the same author, a desired-state language for provisioning and orchestrating servers.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
