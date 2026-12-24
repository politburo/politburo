# Politburo

A control plane for agent topology and communication across machines, providers and accounts.

Politburo gives every agent a durable mailbox, so coding-agent sessions on different accounts can message and direct each other under role-based policy. Sessions reach it today through a command-line client; tools over MCP and waking a session that has stopped are planned. The work itself stays in whatever system already records it, such as GitHub or a ticket tracker. The control plane holds only identity, mail, topology and policy, never the state of work ([#295](https://github.com/politburo/politburo/issues/295)). Who has a piece of work, and how it stands, is kept in the system of record.

## Status

Experimental. The numbers below are the work packages of [docs/plan.md](docs/plan.md#work-packages), each linked to its issue; the design is in [docs/design.md](docs/design.md), with the decisions taken so far, the options set aside and the tests still open.

**Works today.** The minimum version, mail with authority, was shown working on 19 Dec 2026 between cloud sessions on two accounts.

- **Topology as code** ([2](https://github.com/politburo/politburo/issues/4)). A topology file declares teams, positions, roles and grants, and an owner applies it.
- **Positions and report-in** ([3](https://github.com/politburo/politburo/issues/5)). An owner issues an enrolment code for a position; a session reports in with it, is bound to the position and receives its charter.
- **Authority by role** ([4](https://github.com/politburo/politburo/issues/6)). Every send is checked against the grants, and refused unless one covers it. People hold the owner role, which directs every position of its topology.
- **Mail** ([5](https://github.com/politburo/politburo/issues/7)). Send, receive with a wait, read, and acknowledge receipt and that the recipient is done with the message, for sessions and for people. Since 23 Dec 2026 an ack says done and nothing of the work, which is kept in the system of record: `ack --done` is the CLI's one option for it, and the CLI still names an outcome in each such ack, an old option's own word and `finished` for `--done`, since a server from before #296 requires one; a server from #296 on records it nowhere and uses it only to scope the stored command id, so a retry of the same ack finds its stored answer ([#296](https://github.com/politburo/politburo/issues/296)).
- **An HTTP API, a Cloudflare host and a CLI** ([6](https://github.com/politburo/politburo/issues/8), [7](https://github.com/politburo/politburo/issues/9), [8](https://github.com/politburo/politburo/issues/10)). When a host's platform refuses every call, as at a daily limit, the host still answers each as a fault, since nothing it is given tells the two apart, and every fault line in its log points to [When every call fails](#when-every-call-fails), which says what to check ([#222](https://github.com/politburo/politburo/issues/222)).
- **The session kit** ([9](https://github.com/politburo/politburo/issues/11)). Claude Code hooks that make a session report in, arm its listener and send a heartbeat, tell it when its listener has stopped (from 23 Dec 2026, [#255](https://github.com/politburo/politburo/issues/255), with its follow-ups in [#263](https://github.com/politburo/politburo/issues/263), and a listener the CLI started again for a proxy ends with the process that started it, [#264](https://github.com/politburo/politburo/issues/264)), and a list of positions with whether each is present, and for an owner whether its mail is being read ([#256](https://github.com/politburo/politburo/issues/256)).
- **Joining from any repository**, the first steps of bootstrap ([17](https://github.com/politburo/politburo/issues/138)). An invite and `join`, so a session joins from one pasted line ([#140](https://github.com/politburo/politburo/issues/140)); role invites, which give the next free position of a role ([#141](https://github.com/politburo/politburo/issues/141), [#142](https://github.com/politburo/politburo/issues/142)); `init`, which writes the kit's hooks into a repository ([#143](https://github.com/politburo/politburo/issues/143)), and with `--replace` moves the hooks it wrote to another pinned version ([#174](https://github.com/politburo/politburo/issues/174)); the CLI published to npm as `@politburo/cli` ([#139](https://github.com/politburo/politburo/issues/139)); mail sent to a position before its session joined, named to the session when it joins ([#158](https://github.com/politburo/politburo/issues/158)); a tool call that starts no Node within a minute of a heartbeat, with one heartbeat for tool calls at once ([#162](https://github.com/politburo/politburo/issues/162)); and a session bound to its position when it joins in a session that runs the kit's hooks and the claim `join` prints reaches the agent's own tool output, so the hooks give another session sharing its home neither the position's charter nor its mail by accident (the mail commands do not check the binding) ([#163](https://github.com/politburo/politburo/issues/163)), and on a slow machine a hook waits for the list of sessions told by its clock and tells a session when it could not be kept on it ([#219](https://github.com/politburo/politburo/issues/219)), and in a home that holds several positions, each joined by its own session, the hooks act for each as its own ([#199](https://github.com/politburo/politburo/issues/199)), and tell a session that lost one of them to stop as that one alone and carry on as the rest ([#210](https://github.com/politburo/politburo/issues/210)), and an old code or invite run again in a home that keeps a later session's charters is told it was replaced and writes nothing over the later session, keeping only that stop, beside the state when the state is still the replaced session's own, for the hooks to tell ([#251](https://github.com/politburo/politburo/issues/251)); `status` says whether the position is bound, and when no hook bound it, what to do, and tells a session that was told to stop so first, with exit 3 ([#233](https://github.com/politburo/politburo/issues/233)), and `init --here` writes the hooks into a folder that is no repository's top, since a harness runs the hooks of the folder a session runs in ([#227](https://github.com/politburo/politburo/issues/227)). Where a repository's `package.json` pins `@politburo/cli` exactly, at 0.9.0 or later, `init` also writes allow rules for each command a session runs, so a harness's classifier no longer stops a session carrying out a directive ([#288](https://github.com/politburo/politburo/issues/288)). A home that joined one workspace and keeps a session of it, asked to join or act for another, is told the same by `join` and by a session command that names a workspace with no session here: each position it keeps, and that the new one needs a home of its own, through `POLITBURO_HOME` ([#240](https://github.com/politburo/politburo/issues/240)).

**In progress.** Bootstrap's last step: a recorded run of a cloud session in another repository joining with one paste ([#144](https://github.com/politburo/politburo/issues/144)). Applying a topology over a running one ([13](https://github.com/politburo/politburo/issues/15)), whose first steps add positions to a running workspace: the topology keeps every version it applied, so a session's charter stays its own across an apply ([#176](https://github.com/politburo/politburo/issues/176)), an apply records which positions it added and which it kept ([#178](https://github.com/politburo/politburo/issues/178)), and an apply that only adds positions goes through, keeping every bound session, its charter and its mail, which is what staffs this project's reviewer ([#179](https://github.com/politburo/politburo/issues/179)). An owner can now plan an apply with `politburo plan`, which shows every change and what each position holds, and apply with the plan's hash, refused if the topology or the file changed in between; the hash covers only the version planned over, what that version holds and the file, so the sessions and mail a plan shows can still change before the apply ([#195](https://github.com/politburo/politburo/issues/195), [#202](https://github.com/politburo/politburo/issues/202)). The plan marks each change taken or refused, as the apply would judge it, and says whether the apply would go through ([#203](https://github.com/politburo/politburo/issues/203)). It also lists the directives that no grant in the file covers, which still stand; recalling one is still to come ([#206](https://github.com/politburo/politburo/issues/206)). A session can now ask for its charter again with `politburo fetch-charter`, and the server records each handover ([#204](https://github.com/politburo/politburo/issues/204)). A session whose charter changed is now told: its listener fetches the new charter and prints a line saying so, and the plan lists the sessions that an apply would tell ([#205](https://github.com/politburo/politburo/issues/205)). An apply may now change the teams, the memberships and the roles with their grants: the next send is judged under the new grants, and only the sessions whose charter changed are told ([#207](https://github.com/politburo/politburo/issues/207)). An apply may now remove a position no session was ever bound to and that holds no mail, so a count may drop: the apply retires it in the same command, and a key that comes back later gets a new id; the plan says what holds each removal it refuses, a session or mail ([#247](https://github.com/politburo/politburo/issues/247)). The server and the CLI answer a retired position with refusals of their own, so a send to one, a session of one and a code issued for one are each told why ([#246](https://github.com/politburo/politburo/issues/246)). The server can now hold a position as draining, judged at the version it last held: its session's token is served only on the calls that let it hand over, no other session takes it, the position list shows it draining and since when, and its listener prints a line telling it to hand over ([#257](https://github.com/politburo/politburo/issues/257)). A drain can now end on the server: the draining session hands over, or an owner ends it, its tokens then tell its session to stop, and an owner's list keeps the position as retired until its key is held again ([#258](https://github.com/politburo/politburo/issues/258)). The CLI ends one too: a draining session runs `politburo hand-over` once it has handed its work over, an owner runs `politburo end-drain` for a drain whose session is not there, the kit's instructions and the listener's line say when, an owner's list shows a retired position and names `end-drain` for a drain with no session present, and a home that joined with a role invite can join again with it once its position is retired, or with a new one once its session has heard that it is, as its next call to the server tells it. Once a drain has ended, an apply that adds its key back goes through with `politburo apply --fresh`, and the key takes a new position ([#258](https://github.com/politburo/politburo/issues/258)). Mail a drained position's sessions never said they had now goes back to its sender once the drain ends, and the CLI shows it: `listen` and `inbox` print a line for each message that came back, `enrol` and `join` list them, and `politburo fetch-return <delivery>` prints one with its body, whom it was to and why it came back, for a session or with `--as-person` for a person; against a server from before returns, every command works as it did ([#259](https://github.com/politburo/politburo/issues/259)). Next in that package: an apply that removes a position a session was bound to or that holds mail, which drains it ([#259](https://github.com/politburo/politburo/issues/259)).

**Next.** Wake ([12](https://github.com/politburo/politburo/issues/14)): a message wakes a session that is not listening. Its first step is under way: an owner lists the positions whose mail waits with nobody listening, with `politburo positions --as-person --waiting`, each line saying whether to tell its session to listen or open it again, and ending with the session's web address when the session sent one ([#309](https://github.com/politburo/politburo/issues/309)). Later: tools over MCP ([10](https://github.com/politburo/politburo/issues/12)), a web view with sign-in ([14](https://github.com/politburo/politburo/issues/16)), a directory of sessions ([15](https://github.com/politburo/politburo/issues/17)), and search, timed delivery and bridges ([16](https://github.com/politburo/politburo/issues/18)). Assignments and claims ([11](https://github.com/politburo/politburo/issues/13)) and briefs were dropped on 23 Dec 2026 ([#295](https://github.com/politburo/politburo/issues/295)), since each is a state of work.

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
npx -y @politburo/cli@<version> join <invite>
```

The invite carries the server, workspace, topology and enrolment code, so the session needs no settings first; its network must allow the server and the npm registry. `join` reports in, keeps the session's state in its home and prints its position, the listener to arm, the standing instructions and the charter; `join --again --position <position id>` prints them again without a call. For the session kit's hooks in that repository, a person runs `npx -y @politburo/cli@<version> init --write` there and commits the `.claude/settings.json` it writes, in the folder the session runs in, since a harness runs that folder's hooks (`init --here --write` where that folder is no repository's top); `status` then says whether the position is bound to a session; to move to a later version, `init --replace --write` with that version puts its hooks in place of the ones `init` wrote. The published package's own readme is [packages/cli/README.md](packages/cli/README.md).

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
politburo positions --as-person --waiting    # only the positions whose mail waits with nobody listening, each saying what to do; ends 1 on a server that does not report it
politburo end-drain --position <position id> # retires a draining position whose session is not there to hand over
```

`apply` reads YAML or JSON and applies the topology the file names. Over a topology already applied, pass its version with `--base-version`: an apply over a running workspace may add positions, keeping every existing position, its id, its session and its mail, and change the teams, the memberships and the roles with their grants; it may also remove a position no session was ever bound to and that holds no mail, which retires the position in the same apply, so a count may drop; a key removed and added again later gets a new position id, so the retired position's log and mail are never reached under it. Removing a position a session was bound to or that holds mail, and changing a position's role, are refused for now as `topology_reapply_not_supported`, with a detail naming the change and, for a removal, `heldBy` saying which holds it, `session` or `mail`. Before such an apply, `plan` shows, without applying, every change the file makes, each marked taken or refused as the apply would judge it, whether the apply would go through, each position of the applied version with whether it is kept, whether a session is bound and its outstanding mail, the directives no grant in the file covers, which still stand, and a hash: give it to `apply` with `--plan-hash`, and the apply is refused if the topology or the file has changed since. Running `apply` again with the same file is a retry, so a lost answer costs nothing; after a refusal whose cause you have put right, run it with `--fresh`. A run with `--fresh` is a new command each time, so that does not hold for it: after a lost answer, run `plan`, which says "No change." when the file is applied already, and apply again only if it lists a change. After a lost first apply, `plan` is refused as `topology_plan_not_owner` while the topology is still not applied, since it plans only over an applied topology: a first apply needs no plan, so run `apply` again, with `--fresh` if you gave it. A refusal comes back as it was the first time too, so a version conflict for the same file and base, and the same plan hash if one was given, shows the version at that first run; `plan` shows the version now and stores nothing, while `apply --fresh` tries the apply again. `issue-code` prints the prompt to paste into the session that is to staff the position: its one command, `npx -y @politburo/cli@<version> join <invite>`, enrols that session in any repository. The invite in it holds the enrolment code, the one secret the CLI prints. Run from a checkout, which has no published version, give the version the prompt is to run with `--cli-version <version>`. Each run issues a new code, or the same one again with the same `--command-id`. A code is used once and lasts an hour.

A position an apply no longer holds while a session is bound to it drains: its session is told to hand over, and once it has, it runs `hand-over`, which retires the position and tells it to stop. Mail it has not acked does not hold that back: once the drain ends, the mail no session acked receipt of, and only that, goes back to its senders, and leaves the position's mailbox. A sender sees its returns in `listen`, `inbox`, `enrol` and `join`, and reads one with `fetch-return`. When no session is there to hand over, an owner ends the drain with `end-drain`; `positions --as-person` names it on such a row, and shows a retired position until its key is held again.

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
politburo read <delivery>                    # kind, sender and reference, then the body
politburo ack <delivery>                     # receipt; add --done once you are done with it
politburo listen                             # a line per notice as mail arrives, until interrupted
politburo heartbeat                          # tells the server the session is alive; prints nothing
politburo charter                            # prints the charter kept by enrol or fetch-charter, without a call
politburo fetch-charter                      # asks the server for the session's charter now, keeps it and prints it
politburo status                             # which position's session is kept here, without a call
politburo hand-over                          # once a draining session has handed its work over: retires its position
```

`positions` lists each position of the session's topology its grants let it send to, and its own, with the id `send --to` takes, whether a session holds it and is present, and whether it may direct it or only message it, with `send --kind inform`; a position its grants do not reach is not listed. `enrol` keeps the charter beside the state, so `charter` prints it again after a restart. `status` exits 0 when a session is kept for the configured server and workspace and told no stop, 1 when none is, 2 for a usage error such as no server configured, and 3 when the session kept was told to stop, which it says first, so a hook can branch on it. `heartbeat` makes one call and never retries it; it exits 3 when a later session holds the position, or an apply or the end of its drain retired it.

`politburo <command> --help`, or `-h`, prints what that command takes, made from the options it parses; `politburo help` prints every command. `listen` keeps its cursor after each line, so run again it carries on where it stopped; `--once` ends it after the first notices, for a monitor that arms it again. `--json` gives one JSON object per answer for scripts. Exit codes are 0 done, 1 refused, 2 a usage error, 3 this session must stop (a later session holds its position, or an apply or the end of its drain retired it), and 4 a fault or a network failure.

### A Claude Code session: the session kit

The repository's `.claude/settings.json` runs three hooks, `politburo hook session-start` at every start, `politburo hook tool-use` after every tool call and `politburo hook prompt-submit` at each prompt. With `POLITBURO_URL` unset they do nothing. With it set, the first prints the charter kept, the standing instructions and the listener to arm, or how to report in with the invite or the enrolment code from the session's first prompt; the second sends a heartbeat at most once a minute without waiting for it, and tells the agent when the session was replaced, its position retired, or its listener has stopped or has not been heard from when it said it would be; the third tells only that the listener has stopped or has not been heard from, in one short line at a prompt, and nothing else. [docs/session-kit.md](docs/session-kit.md) says what the kit does at each moment and what a deployment sets for a cloud session.

A proxy named in the environment (`HTTPS_PROXY` or `HTTP_PROXY`) carries every call, as a cloud session needs; the CLI starts itself again with Node's `NODE_USE_ENV_PROXY` for it. A plain-HTTP call to a server on the loopback goes through that proxy too, unless `NO_PROXY` covers the loopback.

## When every call fails

A host can stop answering for hours while nothing in Politburo is broken: a platform it runs on may refuse every request once an account reaches a daily or spending limit. A client cannot tell that from a bug, and no platform yet marks its refusal in a way the host can read, so the host says no more than it knows ([#222](https://github.com/politburo/politburo/issues/222)). This section is for the person who runs the host.

**What a person sees.** Every call fails the same way, reads as well as writes: the CLI prints `the server failed: the server answered 500 fault`, or says the server is restarting (`host_unavailable`) for far longer than a restart takes. A listener keeps asking, no mail moves, and sessions carry on with what they had. A limit ends on the platform's own schedule, so this can last until a daily allowance comes back, which may be the next day.

**Where to look.** The host's own log. Every fault line the Politburo host writes begins `Politburo: a fault in` and ends with a pointer to this section, whatever the fault, since the host cannot tell the cause. Between the two are the error's name, message and any marks the platform put on it: the platform's own words for a limit, where it gives any, are in the message. Then the account's usage and limits in the platform's own dashboard, which says whether a limit was reached and when it resets.

**What to do.** If a limit was reached, wait for it to reset or raise it; nothing needs repairing, and calls are answered again as soon as the platform serves them. Meanwhile, a command run again with the same command id is answered with what the server stored, so `apply` without `--fresh`, `enrol`, `join`, and `issue-code` with the same `--command-id` are safe to run again; `send` takes a new id each run, so running it again may send a second copy of a message already stored. If no limit was reached, the fault is a bug: open an issue with the fault line's error name, message and marks, which hold no credential, and never the request.

**On the first host, Cloudflare.** The free plan meets its daily allowance of SQLite rows written first: once an account has written it, its Durable Objects cannot start until 00:00 UTC, so every call fails, reads too, and the Worker logs each as `Politburo: a fault in the Worker`. A spending limit refuses the object's requests and statements with the message `Exceeded the account's spending cap for Durable Objects.` until it is raised or the billing period ends. Past the free plan's daily requests the platform answers with an error page of its own (error 1027) and the Worker never runs, so its log holds nothing for those calls; the CLI reads the page as a fault. The account's usage is under Workers and Durable Objects in the dashboard. [The host's README](packages/host-cloudflare/README.md#the-platforms-daily-limits) says what each kind of call writes and how to size the allowance.

## On the name

A politburo is a small standing committee that sets direction for a much larger organisation and passes it down through a defined hierarchy. That is the shape of this system. The name is inherited from an earlier open source project by the same author, a desired-state language for provisioning and orchestrating servers.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
