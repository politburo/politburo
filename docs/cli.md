# The Politburo command line

## Joining from any repository

A session in any repository, with nothing of Politburo committed there, joins with the published CLI. A topology owner or admin runs `politburo issue-code <position id>` (or `--team <team> --role <role>` for a role invite) and pastes what it prints into the session, whose one command is:

```sh
npx -y @politburo/cli@<version> join - <<'INVITE'
<invite>
INVITE
```

The invite goes on standard input, never as an argument, since npm writes the command line it runs into its debug log, under the npm cache's `_logs`, and an invite given there would stay in that file.

The invite carries the server, workspace, topology and enrolment code, so the session needs no settings first; its network must allow the server and the npm registry. `join` reports in, keeps the session's state in its home and prints its position, the listener to arm, the standing instructions and the charter; `join --again --position <position id>` prints them again without a call, but where this home kept the stop of a closed workspace, when it asks the server once whether the workspace is open again. While a listener for the position still runs on that machine, whether or not a session is bound to it, `join --again --take-from-session-at-work --position <position id>` prints them again, for the session whose own listener that is or on its person's word. For the session kit's hooks in that repository, a person runs `npx -y @politburo/cli@<version> init --write` there and commits the `.claude/settings.json` it writes, in the folder the session runs in, since a harness runs that folder's hooks (`init --here --write` where that folder is no repository's top); `status` then says whether the position is bound to a session; to move to a later version, `init --replace --write` with that version puts its hooks in place of the ones `init` wrote. The published package's own readme is [packages/cli/README.md](../packages/cli/README.md).

To have the CLI as plain `politburo`, install it with `npm install -g @politburo/cli@<version>`; the commands the session kit prints then name plain `politburo` only where the kit can tell that this very copy, or an install of the same version, is the one the shell would run, and `npx` wherever it can't; [the decisions](decisions.md) give the cases. A folder with its own copy at that version keeps `./node_modules/.bin/politburo`, and `issue-code`'s prompt keeps `npx` for a session that may have nothing installed. `npx`, as above, is the way that installs nothing. The unscoped npm package `politburo` is someone else's and has nothing to do with this project: never install it. `init --allow-bare --write` also allows a session's commands run as plain `politburo`; those rules name no version and trust whatever `politburo` comes first on the `PATH`, and the hooks it writes still run `npx` at the pinned version ([#354](https://github.com/politburo/politburo/issues/354)).

With CLI 0.24.0 or later, on a server that supports [standing invites](session-kit.md#a-standing-invite), a topology owner or admin runs `issue-code --standing` to create an invite for a position or role. A session uses `join --standing` to join or rejoin from its environment settings. The owner can list invites with `standing-invites` and stop new joins with `revoke-invite <id>`. Sessions that already joined stay connected.

## Using the CLI from a checkout

The command line runs from source with no build step, on the Node versions `engines` admits (22.21 or later in the 22 line, 24, or 26 and later). After `pnpm install`, run it as `node packages/cli/src/main.ts <command>`. Use `help` to find a command and `help <command>` for its options. The examples below call that `politburo`, as with `alias politburo="node $PWD/packages/cli/src/main.ts"`.

Every command that calls the server reads where it is from the environment; `--url` and `--workspace` override them. The URL is the server's base, without `/w/<workspace>`, and must be `https:` unless the server is on the loopback.

```sh
export POLITBURO_URL=https://politburo.example.org
export POLITBURO_WORKSPACE=acme
```

To explain [how to change a running team](your-own.md#change-a-running-team) without contacting the server, run `politburo help add-position`.

### Open the web view

On a machine with a default browser, run `politburo web`. Use a CLI and server that both support [browser sign-in](design/web-view.md#pages-and-identity). The server operator must [verify log redaction](your-own.md#1-deploy-the-server) first.

Set `POLITBURO_URL` to the server origin or pass it with `--url`. Supply an owner or person token through `POLITBURO_OWNER_TOKEN` or pipe it on standard input. You need no workspace or agent session.

Choose **Continue** within five minutes. This replaces the previous sign-in in that browser and clears drafts. Your inbox lists mail from workspaces that confirmed access. Open **Filters** to narrow the list by workspace or topology. Choose **Retry** to check again. A dot marks new mail. Opening a new message records receipt for that message alone. A message from a position opens your exchanges with it across session generations. A returned message opens your exchanges with its original recipient. Choose **Everything with me** to see your other exchanges in the same workspace and topology. Messages without a position open this wider view directly. **Mark new messages received** acknowledges the new messages displayed on this page. If one fails, use **Try again** for that message. **Done with this message** marks processing separately. Open **Details** for the full time, session generation and delivery outcomes. A used or expired link needs a new run of `politburo web`. Keep the link private. It can appear in local process listings and browser history.

To sign in later without the CLI, open **Help** in the inbox and choose **Manage passkeys**. Add a passkey and follow your device’s instructions. Next time, choose **Sign in with a passkey** at the web address. Success replaces any current sign-in and clears drafts. You can always use a new CLI link, including with JavaScript disabled.

Write below the conversation to answer the selected message. **Inform** shares information. **Ask for work** sends a directive when you have permission. Choose **Add a reference** to include a link. **Send reply** sends immediately to the original session and marks the message received. Check the session generation in **Details**.

If you see **Send unconfirmed**, choose **Check result**. Only use **Retry identical reply** for that same answer. Without script, resubmit the same form if the connection failed. Keep the tab open until you know the result.

### A person: apply a topology, issue codes, bind roles

A person's commands carry the owner token or a person token. It comes from `POLITBURO_OWNER_TOKEN`, or from standard input when that is unset, never from an argument, and the CLI prints it nowhere.

```sh
read -rs POLITBURO_OWNER_TOKEN && export POLITBURO_OWNER_TOKEN
export POLITBURO_TOPOLOGY=build

politburo apply topology/build.yaml          # the version, then "<position id> <key>" per position
politburo issue-code <position id> > prompt  # the prompt to paste, invite in it, on standard output; its expiry on standard error
politburo issue-code <position id> --json    # the answer as JSON, with the code and the invite
politburo bind-role --person <person id> --role admin
politburo unbind-role --person <person id> --role admin
politburo positions --as-person              # groups with ceilings and every position: key, team, role, id, generation or unbound, draining or retired, present or not, last heard, unread mail, last ask for mail, listening, a mark on mail no listener reads
politburo positions --as-person --waiting    # only the positions whose mail waited with nobody listening, and, once listed for about 15 minutes, until a listener asks, a new session takes the position or it retires, read or not, each saying what to do; ends 1 on a server that does not report it
politburo end-session <group-position-key-or-id>  # an owner or admin ends a group session immediately
politburo end-drain --position <position id> # retires a draining position whose session is not there to hand over
```

Choose `admin` for someone who runs an existing team. They can change the topology, issue invites and exchange mail with sessions. Choose `owner` only if they should also decide who holds each role. Both commands default to `owner`. If someone holds both roles, unbinding one leaves the other in place.

`apply` reads YAML or JSON and applies the topology the file names. An entry in a team with `up_to` instead of `count` declares an empty [group](design/groups.md#the-model), and `plan` shows each group’s role, ceiling, open count and whether it is added, kept, changed or removed. Over a topology already applied, pass its version with `--base-version`: an apply over a running workspace may add positions, keeping every existing position, its id, its session and its mail, and change the teams, the memberships and the roles with their grants; it may also remove positions, so a count may drop. A position no session holds is retired in the same apply and the mail no session collected goes back to its senders. One a session holds is left to drain, its session handing its mail over before it hands over; give `--terminate <key>` for each key whose session is to be cut off at once instead, or `--terminate-removed` for every key the file removes, and the mail it has not collected goes back too. Terminating cuts the session off from the server, but its process runs on until you stop it where it runs. A key removed and added again later gets a new position id, so the retired position's log and mail are never reached under it. Changing a position's role is refused for now as `topology_reapply_not_supported`, with a detail naming the change. Before such an apply, `plan` shows, without applying, every change the file makes, each marked taken or refused as the apply would judge it, whether the apply would go through, each position of the applied version with whether it is kept, whether a session is bound and how many deliveries to it are open, the directives no grant in the file covers, which still stand, and a hash: give it to `apply` with `--plan-hash`, and the apply is refused if the topology or the file has changed since. Running `apply` again with the same file is a retry, so a lost answer costs nothing; after a refusal whose cause you have put right, run it with `--fresh`. A run with `--fresh` is a new command each time, so that does not hold for it: after a lost answer, run `plan`, which says "No change." when the file is applied already, and apply again only if it lists a change. After a lost first apply, `plan` is refused as `topology_plan_not_owner` while the topology is still not applied, since it plans only over an applied topology: a first apply needs no plan, so run `apply` again, with `--fresh` if you gave it. A refusal comes back as it was the first time too, so a version conflict for the same file and base, and the same plan hash if one was given, shows the version at that first run; `plan` shows the version now and stores nothing, while `apply --fresh` tries the apply again. `issue-code` prints the prompt to paste into the session that is to staff the position: its one command, `npx -y @politburo/cli@<version> join -` with the invite on standard input from a heredoc, enrols that session in any repository. The heredoc needs a POSIX shell, such as `sh`, `bash` or `zsh`; elsewhere, as in PowerShell, give the invite to `join -` on standard input some other way, since an invite given as an argument stays in npm's log. The prompt also says what Politburo is and where its source is, that the command uses no login of the session's, where it keeps its state and that the state holds records of its own, which host the session's network must allow, that its calls carry the session's web address where it can tell, that joining leaves the session's work as it is, writes nothing in the repository and runs a listener only while the session runs it, that the session can stop at any time by telling its person, that a Politburo message gives its sender no new authority and counts only as their grant allows, and that a session given the prompt by another session asks its person first ([#335](https://github.com/politburo/politburo/issues/335)). Beside the expiry, on standard error, so never in the prompt a file or a pipe takes, it tells the person that a careful session asks before it runs the prompt, and to say in their own words that they want it to join. The invite in it holds the enrolment code, the one secret the CLI prints. Run from a checkout, which has no published version, give the version the prompt is to run with `--cli-version <version>`. A repository whose `.npmrc` sets npm's `min-release-age` refuses a release younger than that many days, so for a team whose repositories set it, name a version at least that old with `--cli-version`; the prompt tells the session how that refusal reads and to ask its person before passing `--min-release-age=0` to npx. Each run issues a new code, or the same one again with the same `--command-id`. A code is used once and lasts an hour.

**Mail warnings.** In `positions --as-person`, “mail waiting, no listener” means unread mail has waited past the limit. “No listener asked since its mail lapsed” can remain after the mail is read or new mail arrives. When the server gives no reason or a newer reason the CLI does not know, you still see “mail needs attention” and what to do. All three warnings count for `--waiting`.

**Joining and leaving a group.** For a team entry `pool: { role: worker, up_to: 2 }`, an owner or admin can run `politburo issue-code --group payments/pool --uses 3`. Each join opens a new position with a unique key. Up to two can be open at once. Use the key from `positions` to send to a member. To address just one generation, use the position id with `--session`. To reach the group’s current sessions together, use `politburo send --as-person --to-group payments/pool --kind inform --body "The checklist is ready."` Other entries with the same role receive no copy.

A member can report unfinished work and run `politburo hand-over` without waiting for a drain. An owner or admin can instead run `politburo end-session <group-position-key-or-id>` using the key or id from `positions --as-person`. Both the list and key lookup stop after ten pages. For a member beyond them, use the position id from the join. The command calls [a separate operation](decisions/586-end-session.md). An older server may refuse it. Update the server before retrying. The position disappears from the list and its tokens stop working. An unfinished delivery goes back even if its receipt was acked. The sender can use `fetch-return` to check the generation and `taken`. Older versions of `sent` may call an owner's end a drain ending or lack wording for `replaced`.

**Changing or removing a group.** Lowering `up_to` leaves every session in place. With five members and a new ceiling of three, three must leave before anyone can join. A role invite cannot be revoked. A spare use can fill a place while the group is open.

Remove the entry and run `politburo plan <file>` to see which members will drain. To cut one off immediately, add `--terminate <member-key>` to both plan and apply. To cut off every removed position, use `--terminate-removed` on both. Give apply the plan’s `--base-version` and `--plan-hash`. If a member joins or leaves before removal, plan again. All unfinished group mail goes back at retirement, even with a receipt. Wait for the last drain to finish before restoring the group. If a previous apply returned `group_draining`, use `--fresh` after planning again.

A position an apply no longer holds while a session is bound to it drains: its session is told to hand over, and, when the apply gave the drain a limit, by when and how long is left, and once it has, it runs `hand-over`, which retires the position and tells it to stop. Mail it has not acked does not hold that back: once the drain ends, the mail no session acked receipt of goes back to its senders, and so does mail sent to one of its sessions that the session was not done with, and leaves the position's mailbox. A sender sees its returns in `listen`, `inbox`, `enrol` and `join`, and reads one with `fetch-return`. When no session is there to hand over, a topology owner or admin ends the drain with `end-drain`; `positions --as-person` names it on such a row, and shows a retired position until its key is held again.

#### Recover the applied file

With a CLI and server that support export, an owner or admin can get the entire current topology. Use the person credential in your own shell, never a session token. Select the topology with `--topology <name>` or `POLITBURO_TOPOLOGY`. Choose a new filename because redirection overwrites an existing file even when the command fails.

```sh
politburo topology export > recovered.yaml && politburo plan recovered.yaml
```

Compare the version in the first comment with the number after `over version` in the plan (`baseVersion` in JSON). The unchanged file should show no changes, though the plan can list kept positions. If the version changed, export again and reconcile your edits. If a server policy has changed, check any refusal before going further.

Edit a copy called `next.yaml`. Run `politburo plan next.yaml`, check the version and changes, and use `politburo apply next.yaml --base-version <n> --plan-hash <hash>` with the reviewed version and new plan hash. Apply ignores comments. Keep the saved file.

The YAML preserves role grants, groups and explicit limits. It leaves out session data, current group members and credentials. Original comments, anchors, order and layout are lost. A large file may use compact JSON under YAML comments. If the whole file cannot fit, recover the original from version control or a backup.

### The deployment owner: stop and reopen a workspace

Use the deployment owner's token and select the workspace with `POLITBURO_WORKSPACE` or `--workspace <id>`. These commands affect every topology in that workspace.

- `politburo workspace close` lists the sessions it will stop. Type `yes` at the terminal to confirm, or supply `--yes` to skip the question. The server refuses sessions and tells them to stop until the workspace reopens. It keeps bindings, codes and mail.
- `politburo workspace open` lets sessions return. It names each topology you take over because no topology owner can sign in. It wakes no session. With CLI 0.22.0 or later, `politburo join --again` clears the stop. With 0.21.0 or earlier, issue a fresh code for the same position with `politburo issue-code <position id>`.

### The deployment owner: manage people

Use the deployment owner's token. A person uses their own token as described in [the guest guide](guest.md).

- `politburo person add <name>` prints the person's token and what to hand them, including the server, workspace and a command to bind a role. Use `--` before a name that starts with a dash. Each run creates a person unless you repeat it with the printed `--command-id <id>` and the same inputs to recover the token.
- `politburo person list` shows each person's workspace count and allowance, whether they can raise send limits, and the workspaces others made with their daily counts of positions heard from and events written.
- `politburo person allow <person>` changes either or both allowances. As with `person add`, use `--workspaces <n>` for the number of workspaces they may create by first apply (0 to 100, default 0 on creation) and `--raise-limits yes|no` for permission to raise send limits (default `no` on creation). This permission covers topologies in workspaces the person made, whoever applies them. Omitted allowances stay unchanged. Withdrawing permission takes effect at the next plan or apply. Retry with the same `--command-id <id>` only if nobody has run `person allow` for that person since. If the original request never reached the server, a retry could undo the later change.
- `politburo person renew <person>` prints a replacement token and invalidates all earlier ones. Before renewing, warn the person that this ends their browser sessions, unused sign-in links and passkeys. Roles, mail and workspaces stay. Repeating with the same `--command-id <id>` prints the current token without renewing again. Both `add` and `renew` take `--workspace <name>` for the handover, defaulting to `POLITBURO_WORKSPACE`.
- `politburo person remove <person>` previews the topologies you would take over and the workspaces that would close. On servers that report remaining roles, the preview also lists the roles the person would keep and the owners who can unbind them, even in a closed workspace. Removal closes each workspace the person made where no topology would keep an owner who can sign in. This stops every session in it. You can reopen it with `workspace open`. The command reads the owner token only from `POLITBURO_OWNER_TOKEN`. To confirm at a terminal, type `yes`, press Enter, then end input with Ctrl-D. Removal stops the person's token immediately. Run it again to finish an interrupted removal.

### A person: their own mail

A person sends and reads their own mail with the session's mail commands and `--as-person`, which acts as the person the owner token or person token names, in the topology from `--topology` or `POLITBURO_TOPOLOGY`. It is never assumed: without `--as-person` the commands act as an enrolled session, even in a shell that holds an owner token.

```sh
politburo send --as-person --to <position id> --body "Cut the release."
politburo sent --as-person --message <id>    # one message you sent
politburo inbox --as-person                  # "<delivery> <message> <cursor>" per notice, from cursor 0
politburo inbox --as-person --after <cursor> # only what came after; the cursor to pass next goes to standard error
politburo read --as-person <delivery>
politburo ack --as-person <delivery>         # receipt; add --done once you are done with it
```

Nothing is kept on disk for a person, so the cursor is yours to pass; `--advance`, `--all`, `--unread` and `--position` are a session's. A topology owner or admin directs and messages the topology's positions, and no person sends to people. When the token comes on standard input, a send's body comes from `--body` or `--body-file`. `listen` is a session's command: a person is never notified.

### A session: enrol, then send, read and listen

Use `--to-people` to ask for help. All three ways to write to people default to `inform`. A message to everyone counts against each role with a holder. If one role is at its limit, the whole send fails. You can still write to the other role separately. Older servers refuse the new addresses and `--role admin` without storing that attempt. An earlier attempt may have succeeded before a rollback. Check `politburo sent` before sending again.

For [one message to several sessions](your-own.md#send-one-message-to-several-sessions), choose `--to-team app`, `--to-group app/builders` or repeat `--to-session ID@GENERATION` for up to 30 positions. Take both values from the same line of `positions`. Give `--kind inform` or `--kind direct`. The CLI prints the message id and each delivery id on separate lines. A refusal ends the attempt. A notice, `inbox` and `read` show how many others got a copy when both client and server support it.

A session enrols once with a code, and the CLI keeps its tokens in a file only its user can read, under `POLITBURO_HOME` (`~/.politburo` by default). The code comes from `POLITBURO_ENROLMENT_CODE` or standard input.

```sh
politburo enrol < code                       # prints the position, its charter and the mail waiting
politburo positions                          # whom it may send to: a line each, with the id, ending "may direct" or "may message"
politburo send --to <position id> --body "Ship the release notes."
politburo send --to-people < note.txt        # owners and admins, one copy per person
politburo send --to-admins < note.txt        # admins only
politburo send --to-owners --kind inform < note.txt  # owners only, including on older servers
politburo sent --message <id>                # every delivery of the message, in one answer
politburo sent                               # this session's deliveries, newest first
politburo fetch-return <delivery>            # read a returned message and why it came back, no ack needed
politburo inbox                              # "<delivery> <message> <cursor>" per notice, without waiting; one line on standard error when none
politburo inbox --unread                     # every notice this session has not acked, before the cursor too
politburo read <delivery> --ack              # kind, sender (its key, too) and reference, then the body; then acks receipt
politburo ack <delivery> --done              # once you are done with it; plain ack acks receipt of a message read without --ack
politburo listen                             # a line per notice as mail arrives, until interrupted
politburo heartbeat                          # tells the server the session is alive; prints nothing
politburo charter                            # prints the charter kept by enrol or fetch-charter, without a call
politburo fetch-charter                      # asks the server for the session's charter now, keeps it and prints it
politburo status                             # which position's session is kept here, without a call
politburo hand-over                          # leave a group or finish a drain after handing over the work
```

#### Set a receipt deadline

A session or a person (`--as-person`) can limit how long a message waits for a receipt. For example, `politburo send --to app/lead --collect-within 1h30m --body "Review the release notes."` gives the recipient 90 minutes. Use `--to` with a position key or id, including a group member. To reach only one session, use its position id with `--session <generation>`. Messages to people, teams, groups and selections (`--to-session`) cannot have this limit.

Give whole days, hours and minutes in that order, from `15m` through `30d`. Omit the option for no deadline. If an older server refuses the option, check `sent` as a session or ask the recipient as a person before trying again. A new send creates another message.

The second line of a limited send’s output gives the last instant for receipt in UTC. That instant still counts. The same deadline appears on waiting deliveries in `sent` and `sent --message <id>`, and in `listen`, `inbox`, mail handed over by `join` and `read`. Owners and admins see the earliest outstanding deadline beside the unread count in `positions --as-person`. JSON gives `collectBy` or `earliestCollectBy` in milliseconds since the Unix epoch.

Reading alone leaves the clock running. Acknowledge receipt before acting with `read <delivery> --ack` or `ack <delivery>`. Check that the ack succeeded, especially during a drain when `read --ack` skips it. Receipt ends the deadline. Processing may take longer. If collection expires, do not act on the message. The sender can use `fetch-return` to see why it came back. A return of `collection_expired` means no receipt was acknowledged in time. Someone may have read the body.

#### Check sent mail

Give `politburo sent --message <id>` the message id printed first by `send`. Only the original session or person with current access can see the recorded address and all deliveries together. Each line shows the generation where recorded and the latest state. A return gives the reason and whether receipt was acknowledged. Use `--json` for the full answer, including `taken` on returns.

`politburo sent` lists up to 20 deliveries with the message, recipient, state, reason for a return and reference. Use `sent <delivery>` for one, `sent --before <cursor>` for older mail or `sent --not-acked` for deliveries with neither a receipt nor a return. Standard error tells you how to continue. `--json` includes the cursor, kind and recipient id. Mail addressed to one session can still come back after receipt until that session acknowledges it as done.

`positions` lists each position of the session's topology its grants let it send to, and its own, with the id `send --to` takes, whether a session holds it and is present, and whether it may direct it or only message it, with `send --kind inform`; a position its grants do not reach is not listed. `enrol` keeps the charter beside the state, so `charter` prints it again after a restart. `status` exits 0 when a session is kept for the configured server and workspace and told no stop, 1 when none is, 2 for a usage error such as no server configured, and 3 when the session kept was told to stop, which it says first, so a hook can branch on it. `heartbeat` makes one call and never retries it; it exits 3 when a later session holds the position, an apply or the end of its drain retired it, or the server's owner closed the workspace.

`politburo version` prints the CLI version. `politburo <command> --help`, or `-h`, prints what that command takes, made from the options it parses; `politburo help` prints every command. `listen` keeps its cursor after each line, so run again it carries on where it stopped; `--once` ends it after the first notices; before its first wait it prints again what it printed and this session has not acked, once in ten minutes, and `inbox --all` ends the line of such a notice with `not-acked`; the session kit arms plain `listen` under a monitor, which ends it with a signal, and arms it again then. `--json` gives one JSON object per answer for scripts. Exit codes are 0 done, 1 refused, 2 a usage error, 3 this session must stop (a later session holds its position, an apply or the end of its drain retired it, or the server's owner closed the workspace, which `join --again` ends once it is open; `join --again` itself ends with 0 when it prints a stop), and 4 a fault or a network failure.

### A Claude Code session: the session kit

The repository's `.claude/settings.json` runs four hooks, `politburo hook session-start` at every start, `politburo hook tool-use` after every tool call, `politburo hook prompt-submit` at each prompt and `politburo hook stop` as each turn ends. With `POLITBURO_URL` unset they do nothing. With it set, the first prints the charter kept, the standing instructions and the listener to arm, or how to report in with the invite or the enrolment code from the session's first prompt; the second sends a heartbeat at most once a minute without waiting for it, and tells the agent when the session was replaced, its position retired, its workspace closed, or its listener has stopped or has not been heard from when it said it would be; the third tells only that the listener has stopped or has not been heard from, in one short line at a prompt, and nothing else; the fourth holds a turn once, so the agent arms the listener, when the position certainly has no listener. [docs/session-kit.md](session-kit.md) says what the kit does at each moment and what a server sets for a cloud session.

A proxy named in the environment (`HTTPS_PROXY` or `HTTP_PROXY`) carries every call, as a cloud session needs; the CLI starts itself again with Node's `NODE_USE_ENV_PROXY` for it. A plain-HTTP call to a server on the loopback goes through that proxy too, unless `NO_PROXY` covers the loopback.


## Command reference

Run `politburo help` for the index by audience. Pick a command with `politburo help send`, `politburo send --help` or `politburo send -h`. All three show the same options, defaults, warnings and link here. For shared settings and exit codes use `politburo help environment`. The offline guide `politburo help add-position` can use session options to select local context.

For a person's commands, supply the owner or person token through `POLITBURO_OWNER_TOKEN` or standard input unless stated otherwise. See [personal mail](#personal-mail) for commands that can also act as a session. See [environment](#environment) for shared options and how to turn off session links.

### join

**`join - | join <invite>`**

Report in with an invite, as a topology owner's issue-code prints it, keep the session's state and where it joined, and print what the session needs: where it joined, its position, the listener to arm, the standing instructions and the charter.

Give the invite on standard input with -, from a heredoc, so it is in no command line; as an argument it is still read, for prompts printed before it came on standard input. Any of POLITBURO_URL, POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY set must name what the invite does. Afterwards a session's commands use where it joined for what the environment leaves unset.

- `--again` Print it all again, without a call but where this home kept the stop of a closed workspace, when it asks the server once whether it is open again. While a listener for the position runs on this machine, it prints one paragraph instead, binds nothing and ends with 1.

- `--position <id>` With --again, the position whose session to print, when a home keeps several.

- `--take-from-session-at-work` Print the position's texts and keep a binding claim on it, which the kit's tool-use hook takes to bind this session, even while a listener for it runs on this machine: for the session at work after a compaction, whose own listener that is, or when a person says to take the position, as one may for a session resumed.

- `--standing` Report in with the standing invite in POLITBURO_STANDING_INVITE, sent as it is set, at the server and workspace that POLITBURO_URL and POLITBURO_WORKSPACE name, with POLITBURO_TOPOLOGY set too, all four required. The session joins the invite's own topology, as the server answers, and says so where POLITBURO_TOPOLOGY names another. The harness's conversation id, where it sets one, keys what this home keeps, so the next join in the same conversation goes on with the same session. Takes no invite, --again or --position.

### enrol

Report in with an enrolment code and keep the session's state.

The code comes from POLITBURO_ENROLMENT_CODE or standard input.

When the code gives back a session whose listener runs on this machine, it prints one paragraph, binds nothing and ends with 1.

- `--take-from-session-at-work` Bind and print all the same, as join's option of that name does.

### send

Send a message from the session, and print its id.

- `--to <position>` The recipient: a position's key, such as app/workers-1, or its id.

- `--to-team <path>` Current sessions on one team.

- `--to-group <key>` Current sessions in one group.

- `--to-session ID@GENERATION` Repeat for up to 30 positions.

- `--to-people` All owners and admins, once each.

- `--to-owners` Owners only.

- `--to-admins` Admins only.

- `--session <generation>` With --to and a position's id, never its key: only the session of that generation, as read names a sender's; it comes back if that session ends before it is acked as done.

- `--kind direct|inform` Default: direct to a position, inform to people.

- `--body <text> | --body-file <path>` The body; standard input if neither.

- `--collect-within <duration>` With --to, optionally --session. Receipt due in 15m to 30d, e.g. 1h30m. Prints the UTC deadline after the id. Without a receipt ack in time the message comes back, even if read.

- `--reference <uri>` A URI the message points at.

Choose one address. For any multicast form give --kind, and expect the message id then each delivery id, one per line.

- `send --to-group app/builders --kind inform --body "Update"`

- `send --to-team app --kind inform --body "Update"`

- `send --to-session a@1 --to-session b@2 --kind direct --body "Claim first"`

For `--as-person`, see [personal mail](#personal-mail).

### inbox

List the notices after the saved cursor, one line each: delivery, message, cursor, and the returns of mail sent, with "returned" after the cursor. Never waits.

- `--advance` Keep the cursor after what was listed.

- `--all` List from the start instead, with "not-acked" after the cursor of each notice whose receipt this session has not acked.

- `--unread` List every notice whose receipt this session has not acked, before the saved cursor too, however many pages back.

After the listener's "server failing:" line, run it about every 15 minutes until it lists, empty or not. A notice or a "returned:" line from the listener does not end it, since as it starts the listener prints again what this session has not acked, which can come before a receive works. None of "server answering:", "draining:" and "charter changed:" shows that mail moves, since each can come before a receive works; and a listener armed again counts afresh, so it may never print "server answering:".

A refusal from inbox does not end the wait for mail. inbox keeps no cursor unless given --advance, so the listener may print again what it lists: read and ack each notice once, and read each return once with fetch-return.

**`inbox --as-person`**

List the person's own mailbox instead of a session's.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

- `--after <cursor>` List after it. Default: 0. The cursor to pass next goes to standard error; nothing is kept.

### read

**`read <delivery>`**

Print a message: kind, sender, to for mail sent to one session, reference, then the body. The sender is named by its position's key, where the server gives it.

A character of the body that would not show as sent is printed as an escape, on a terminal, a pipe or a file alike, and one line on standard error says how many; --json gives the text exactly.

Mail sent to one session alone has a "to:" line naming its generation: it goes back to its sender if that session ends before it is acked as done, so ack it as done once dealt with or passed on.

- `--ack` Then ack receipt, once the message is printed; a message that could not be printed is not acked, and one acked as done already is said to be so on standard error, but for --json.

While the position drains it acks nothing, and says so on standard error, with the time the drain ends by and how long is left when its apply gave it a limit: `ack <delivery>` acks receipt of mail you will deal with.

For `--as-person`, see [personal mail](#personal-mail).

### fetch-return

**`fetch-return <delivery>`**

Print a message this session sent that came back: kind, recipient, reference, when it was sent and returned and why, then the body, its hidden characters escaped as read prints them, and said on standard error; --json gives the text exactly.

Needs no ack.

For `--as-person`, see [personal mail](#personal-mail).

### sent

**`sent [<delivery>]`**

List the mail this session sent, newest first, at most 20, one line each: delivery, message, the recipient by its key (by its id where the server gives none, or the people by their role), and what became of it in words, for a return why it came back, then the reference. With a delivery id, that delivery alone. When more follow, standard error says how to list them; --json gives each delivery's cursor, kind and recipient's id.

- `--not-acked` Only those whose receipt no session acked and which did not come back.

- `--before <cursor>` List those before it.

- `--message <id>` Show the recorded address and all deliveries of one message, including session generations and whether returned mail had receipt acked. Only the original sender has access.

- `--as-person` With --message, act as the sending person.

- `--topology <name>` With --as-person, default POLITBURO_TOPOLOGY.

Mail sent to one session, with send --session, can still come back once its receipt is acked, until that session acks it as done, so --not-acked is no sign it is in hand.

### ack

**`ack <delivery>`**

Ack receipt; with --done, ack that you are done with the message instead, so a later session is not handed it when it reports in. It says nothing of the work it asked for: say where that stands in the system of record, and tell whoever directs you there.

For `--as-person`, see [personal mail](#personal-mail).

### listen

Wait for mail and print a line for each notice as it arrives: delivery, message, cursor. Keeps the cursor after each line, so run again it carries on from there. Runs until interrupted, or, started again by the CLI to use a proxy, until the process that started it ends, or until a line it writes to standard error while it goes on listening is lost, when it ends with 4.

- `--once` Exit after the first notices or returns, which may be ones printed again.

- `--wait <ms>` How long each receive may be held, from 1000 to 300000. Default: POLITBURO_LISTEN_WAIT, else 45000.

When the server says the session's charter changed, fetches and keeps it and prints a line that begins "charter changed:", or with --json {"charter":{"changed":true,"version":N,"kept":K}}.

When the server says the position drains, prints a line that begins "draining:", or with --json {"draining":true}, once a run.

When its apply gave the drain a limit, the line says the time it ends by and how long is left, and the JSON adds "drainEndsBy", that time, and "drainLeft", the time left, both in milliseconds.

A message this session sent that came back is a line that begins "returned:", or with --json {"returned":{...}}, in its place among the notices; read it with fetch-return.

Once every call has failed for ten minutes, prints a line that begins "server failing:", or with --json {"server":{"failing":true,"seconds":N}}, and asks every five minutes; when the server answers again, prints a line that begins "server answering:", or with --json {"server":{"answering":true}}. Neither ends --once.

As it starts, prints again each notice through the cursor whose receipt this session has not acked, and each return printed and not yet fetched, but for those it printed again in the last ten minutes, which it prints once that time has passed if it is still running. A run prints no line twice. A server from before #523 cannot list the notices, so then it prints again only the returns: inbox --all lists the rest.

A person is never notified, so --as-person is refused.

### heartbeat

Tell the server the session is alive; prints nothing when heard. One call, never made again after a failure.

### charter

Print the charter kept, by enrol or fetch-charter, without a call.

### fetch-charter

Fetch the session's charter at the topology version its position is at now, keep it in place of the one kept, and print it as charter does. The server records the handover.

### positions

List the positions of the session's topology it may send to, and its own, one line each: key, team, role, id, generation or unbound, how long and since when it drains when a re-apply removed it, present or not present, when last heard from (which may be up to a minute behind), and may direct, may message (send to it with the kind inform) or this session.

**`positions --as-person`**

List every position of a topology, one line each, as a session's positions does but without how it may address it, and with whether its mail is read: how much waits that the session now bound has not acked receipt of, when its listener last asked (up to five minutes behind), whether it listens, and "mail waiting, no listener" when mail has waited past the window with no listener asking (once a position has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; a session that has just reported in may be listed so at once, for mail that waited past the window before it came, until its listener asks or it acks that mail, since report-in is no ask).

A recorded lapse says "no listener asked since its mail lapsed", even after new mail arrives. An older server or a reason this CLI does not know gives "mail needs attention".

Each warning says what to do: tell a session still present to listen, open one that is gone again, give a position no session holds one with an invite, or run end-drain for uncollected mail left at retirement. Mail taken but unfinished that stays there is counted separately. Its sender may need to send it again. A position whose drain ended is listed as retired until an apply adds its key again, and one draining with no session present names end-drain. Last comes the web address the position's session gave, when it gave one, which the server keeps as the session's own word and does not check.

Groups follow with role and ceiling, unless --waiting.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

- `--waiting` Only the positions whose mail waits with nobody listening, or whose mail lapsed with no listener asking since; a server that does not report it ends with 1.

### hand-over

Retire this position and stop working as it. A group session can leave without a drain. Report unfinished work first. All its mail without a processing ack goes back, including mail it took. Keep the listener armed until hand-over and stop it afterwards.

A numbered position must be draining. Open mail cannot hold it back, so finish or report what you can first. Run again after a lost answer, it says the position is already retired and ends with 0.

To hand over after a "draining:" line: when the line gives a time, hand over before it, since the drain ends then by itself and the session's calls are refused after; finish or put down what you are doing, tell whoever directs you, and inform the positions that positions lists, or the owners and admins with send --to-people when it lists none (send --to-owners on older servers), of what is unfinished and where it stands.

From then on read --ack acks no receipt, and says so: ack receipt, with `ack <delivery>`, only of what you will deal with. Mail no session of the position acked receipt of goes back to its sender at the hand-over, or when that time passes; mail an earlier session acked does not, even if this one never did: deal with it, or tell whoever directs you it is unfinished.

Mail sent to this session alone, which read shows with a "to:" line, goes back at the hand-over, or when that time passes, unless acked as done, receipt acked or not: ack it as done once you have dealt with it or passed it on. Keep the listener armed until you run hand-over, and never again after; a later "draining:" line asks nothing more. A session that holds several positions gives each of these commands the same position as here.

### status

Say, without a call, whether a session is kept here for the server and workspace, for which position, and whether it is bound to a session; for a binding claim no hook bound, why that may be and what to do; for a session told to stop, that first. Exits 0 when one is kept and not told to stop, 1 when none is, 2 for a usage error, which includes no server configured, and 3 when the session kept was told to stop.

### hook

**`hook session-start, hook tool-use, hook prompt-submit, hook stop`**

The session kit's hooks, for a project's Claude Code settings. session-start prints the charter kept, the standing instructions and the listener to arm, or how to report in; tool-use starts a heartbeat at most once a minute, detached, tells the agent after every tool call once one learned the session was replaced, its position retired or its workspace closed, and tells it, once a hook a minute and a half after the first still finds it so, then again each ten minutes, when its listener has not written when it said it would; prompt-submit tells only that the listener stopped, in one short line, and prints nothing else; stop, as a turn ends, holds it once with a block decision on standard output when the position certainly has no listener, so the agent arms one. They do nothing when POLITBURO_URL is unset and no session joined here, and end with 0 whatever goes wrong, but tool-use telling the agent, with 2, as Claude Code reads a hook's exit; prompt-submit and stop always end with 0. Given --hook-input whose input names the session, a state bound to another session gets one line from session-start or tool-use in place of the charter, instructions and heartbeat (tool-use may first say a binding claim or a lapsed marker could not be taken away); without a session id a hook has nothing to compare.

- `--hook-input` Read the harness's input for the hook, as JSON, from standard input: the kit's hook lines give it. Without it the hook reads nothing and binds nothing.

### init

Print the settings that run the session kit's hooks, through the published CLI with npx, and with --write write them to .claude/settings.json at the repository's top, for the sessions that run there, to review and commit. A harness runs the hooks of the folder a session runs in, so a session in any other folder, a subfolder included, needs --here.

Each hook starts nothing unless the state folder holds sessions. A file with a person's own hooks for SessionStart or PostToolUse is refused, never merged into; a person's own UserPromptSubmit hooks are left as they are, the prompt hook to be joined to them by hand; with --replace, hooks exactly as an init wrote them are replaced, and the prompt hook joined among a person's own is moved, one copy kept.

A CLI before 0.7.0 has no prompt hook: none is written for it; the one an init wrote is taken away with --replace, and one joined among a person's own is left for them to take away.

The stop hook is written for a CLI after 0.25.0 alone, the same way: a person's own Stop hooks are left as they are, the stop hook to be joined to them by hand, and one joined among them is named, never moved. Its other settings are kept.

Where package.json at that top names @politburo/cli at one exact version, as a dependency or a development one, the hooks run that version, and init adds to permissions.allow one rule for each command a session runs, run as ./node_modules/.bin/politburo from the folder's root, leaving the person's own rules as they are: a harness's classifier then judges none of them, so the text of a message a session sends is not looked at before it goes. The rules allow a session's commands, which can act as a person where an owner token or a person token is in its environment or in a file it can read, so keep both kinds out of the environment of a session that runs under these rules, and out of any file it can read.

The rules never allow commands that change the team, people or settings. These include apply, plan, topology, issue-code, bind-role, unbind-role, end-drain, end-session, person, workspace and init.

Rules an earlier init wrote stay where this one writes none, to be removed by hand.

Anywhere else, or with --hooks-only, it writes the hooks and no rules for ./node_modules/.bin/politburo, and says what to add unless --hooks-only was given. --allow-bare writes its rules for plain politburo with or without a pin, and is refused with --hooks-only.

It never edits package.json and installs nothing.

- `--write` Write the file instead of printing it.

- `--replace` Put this version's hooks in place of the ones an init wrote.

- `--here` Write into the folder init runs in, for the sessions that run in it: any folder that is no repository's top, a subfolder of one included.

- `--cli-version <v>` The CLI version the hooks run, 0.3.0 or later, since an older CLI refuses the --hook-input the lines pass. Default: this CLI's own, which run from source is none: then give it. Where package.json pins the CLI, that version, and naming another is refused.

- `--hooks-only` Write the hooks alone, and no allow rules, where package.json pins the CLI.

- `--allow-bare` Also allow a session's commands run as plain politburo, for a CLI installed on the PATH. These rules name no version: they trust whatever politburo comes first there. The hooks still run npx.

### apply

**`apply <file>`**

Apply a topology file, YAML or JSON, to the topology it names, and print the version and a line per position: id, key.

Over an applied topology, give its version as the base: the apply may add positions, keeping every one there and its id, remove positions, and change the teams, memberships and roles. A kept key keeps its role. To change roles, add a position with the new role under another key and remove the old position. After the apply, the old session can hand over during the drain before the new session joins.

A key removed that no session holds retires at once, the mail no session collected going back to its senders. One a session holds is left to drain, its session handing its mail over and what it has not collected going back once it ends, unless it is terminated: its session is then cut off from the server and the mail it has not collected goes back, but its process runs on until stopped where it runs. A key removed and added again gets a new id.

Lowering a group ceiling ends no sessions. Removing a group drains its members except those terminated. All unfinished group mail goes back when each position retires. Wait for the last drain to end before adding the group back.

- `--base-version <n>` The version it replaces. Default: 0.

- `--terminate <key>` Terminate this key removed rather than leave it to drain; give it once for each key, with --plan-hash. Default: none.

- `--terminate-removed` Terminate every key the file removes, with --plan-hash.

- `--drain-within <d>` How long each session left to drain has to hand over, such as 90m, 12h or 1d12h: from 15m to 30d. Once it has passed, the drain expires: its session is cut off and the mail it has not collected goes back. Refused when the apply drains no key. Default: none, and a drain lasts until it ends.

- `--plan-hash <hash>` The hash plan printed: the apply is refused if the topology, the file or a session at a key it removes has changed since. Needed to terminate, from a plan run with the same --terminate or --terminate-removed. Default: none, and no such check.

- `--fresh` Send a new command id, for a re-run after a refusal whose cause is put right. Without it the id is made from the file, the base, the plan hash, the keys to terminate and the drain's limit when they are given, so a re-run of the same file with the same hash is a retry, and a refusal comes back as it was the first time, its current version or hash included.

### topology

**`topology export`**

As an owner or admin, print the current topology as YAML.

Save it to a file and run plan first. Apply ignores the version comment. Match the plan version to the comment or export again. Give --base-version and --plan-hash explicitly.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

- `--url <url>` Server URL.

- `--workspace <name>` Workspace to read.

### plan

**`plan <file>`**

Read a topology file as apply does and print, without applying it, every change it makes to the version applied, each marked taken or refused as an apply over that version would judge it, whether that apply goes through, each position of that version with whether it is kept, whether a session is bound and how many deliveries to it are open, which no one has acked as done, the directives no grant in the file covers, which still stand, the positions draining and since when, and the plan's hash to give apply. A read: nothing is stored.

Each position removed says whether it retires at once, drains or is terminated, with the mail that goes back and when its session was last heard from. Each group shows its open count and how many must leave before another session can join.

- `--terminate <key>` Plan the apply that terminates this key removed; give it once for each key.

- `--terminate-removed` Plan the apply that terminates every key the file removes.

- `--drain-within <d>` Plan the apply that gives its drains this limit, which the hash covers.

### issue-code

**`issue-code <position>`**

Issue an enrolment code for a position, named by its key or its id, and print the prompt to paste into the session that is to staff it, with its invite; the code's expiry goes to standard error, with a line asking you to say in your own words, when you paste it, that you want the session to join.

With --json, the answer with the code and the invite, and no prompt.

- `--cli-version <v>` The CLI version the prompt's npx line names. Default: this CLI's own, which run from source is none: then give it.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

- `--command-id <id>` Run again with the same id, it prints the same code and invite. Default: a new id, and a new code, each run.

**`issue-code --team <team> --role <role> [--uses <n>]`**

Issue a role invite instead: one invite that each of up to n sessions joins with, each taking a free position of the role in the team (default 1, at most the role's positions there).

Takes the options above but a position.

**`issue-code --group <team/name> [--uses <n>]`**

Invite sessions to a group. The use count defaults to 1.

A group session can leave with hand-over.

**`issue-code --standing <position> | --standing --team <team> --role <role>`**

**`issue-code --standing --group <team/name> [--seats <n>]`**

Issue a standing invite instead, for an environment whose sessions join at the start of each conversation: it counts no uses, can give a session its old position back, and lasts until it expires or is revoked. Prints the four settings to give the environment, the invite among them as its one secret, and the command a prompt tells a session to run. Takes the options above but --uses.

- `--seats <n>` With --team and --role, and needed there: how many of the role's positions its sessions may hold at once. For a group, defaults to one and cannot exceed its ceiling.

- `--days <n>` Its lifetime, 1 to 365. Default 90.

- `--replaces <id>` Renew that standing invite: the new one revokes it and keeps the seats its sessions hold. It covers the same position, group or team and role, and may name a revoked or expired invite.

- `--allow-direct` Allow a role that may direct, which then holds one seat.

### standing-invites

List a topology's standing invites: what each covers, its positions, its expiry, revoke or replacement, its last use and any reason joins by it are refused. Never their text.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

### revoke-invite

**`revoke-invite <id>`**

Revoke a standing invite, named by its id: it admits no new session, and the sessions that joined by it stay until they leave. A standing invite that issue-code --standing gives with --replaces <id> keeps their seats; one given without it cannot take them, and an enrolment code issue-code gives for a position takes its seat.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

### roles

**`bind-role, unbind-role`**

Bind a person to a role in a topology, or unbind them.

- `--person <id>` Their person id.

- `--role owner|admin` Default: owner. Only owners may bind roles.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

### person

**`person add <name>`**

Add a person to the server, as its owner, and print their token, with what to hand them: the server, a workspace and the bind-role line that gives them a role. Nothing keeps the token: only a run with the command id it prints shows it again.

A name that begins with a dash goes after --.

- `--workspace <name>` The workspace the hand-over names. Default: POLITBURO_WORKSPACE.

- `--command-id <id>` Run again with the same id, it prints the same person and token, and refuses another name or another --workspaces or --raise-limits. Default: a new id, and a new person, each run.

- `--workspaces <n>` How many workspaces of their own they may make, 0 to 100, each by applying a topology where no one has. Default: 0.

- `--raise-limits yes|no` Whether a topology in a workspace they made may raise the limits on sending. Default: no.

**`person allow <person>`**

Set a person's allowance, as the server's owner: the --workspaces and --raise-limits that person add takes, either or both, changing only what it names. A yes taken back holds from the next plan or apply in a workspace they made.

- `--command-id <id>` Run again with the same id, it changes nothing more. Default: a new id.

**`person list`**

List the server's people, with how many workspaces each made of how many they may, and whether they may raise the limits, and each workspace someone else made, with the positions it heard from and the events it wrote in a day.

**`person remove <person>`**

Remove a person from the server: show which topologies the server's owner would take over, where no owner who can sign in would be left, and which workspaces would close.

Servers that report remaining roles also show who can unbind them. Read standard input and remove the person only if it says yes. Their token stops at once.

The owner token comes from POLITBURO_OWNER_TOKEN alone. Run again, it finishes a removal cut off, moving nothing twice.

**`person renew <person>`**

Print a new token for a person, as the server's owner, once: every token of theirs from before then reads as nobody, and their roles, mail and workspaces stay. Refused for a person who was removed.

- `--workspace <name>` As for person add.

- `--command-id <id>` Run again with the same id, it renews nothing more and prints their current token. Default: a new id, which renews again.

### end-session

**`end-session <group-position-key-or-id>`**

An owner or admin can end an active group session at once.

Use its key or id. If the key is beyond the first ten pages of positions, give its id. The position retires, disappears from the list and returns all unfinished mail, including mail the session took. A spare invite use can fill the place again.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

### end-drain

End the drain of a position, whatever its session has done, which retires it: for a session that will not hand over.

Mail it has not acked does not hold it back. On a position already retired, named by its id, it is refused and ends with 1, but still returns any mail a cut-off end of its drain left; a key names a draining position alone.

- `--position <key|id>` The draining position, or by its id one retired.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

### web

Open a five-minute sign-in link in your default browser.

Choose Continue to sign in with your owner or person token.

This replaces the previous sign-in and clears drafts.

- `--url <origin>` The server origin. Default: POLITBURO_URL.

### workspace

**`workspace close`**

Stop every session in the workspace, for the server's owner token alone: each is refused, and told to stop, until the workspace is opened. It takes nothing away, no binding, code or mail. It lists first what it will stop, and closes only when you type yes at the terminal or give --yes.

- `--yes` Close without asking.

**`workspace open`**

Let the sessions of a closed workspace come back. It wakes nobody, and makes you an owner of each topology there with no owner who can sign in, as after a removal closed it, and names each one: a stopped session comes back when it runs join --again.

### personal mail

**`send, read, fetch-return, ack --as-person`**

Act on the person's own mailbox instead of a session's.

- `--topology <name>` Default: POLITBURO_TOPOLOGY.

A person's send takes --session too, beside a position's id, with the generation positions --as-person gives for it.

With the token on standard input, send's body comes from --body or --body-file.

### version

Print the CLI version with `politburo version` or `politburo --version`.

### help

Use `politburo help`, `politburo --help` or `politburo -h` for the index. See the [command reference](#command-reference) for topics.

## Environment

Use `politburo help environment` offline. Each command lists the options it accepts.

- `--url <base>` selects the server. It defaults to `POLITBURO_URL`.
- `--workspace <id>` defaults to `POLITBURO_WORKSPACE`.
- `--json` prints JSON for scripts.
- `--position <key|id>` selects a session when a workspace has several. Use a key such as `app/workers-1` or an id. The default, `POLITBURO_POSITION`, takes an id only. Setting an owner or person token never switches a session to person mode.
- `POLITBURO_HOME` holds private state and defaults to `~/.politburo`.

A session's calls include a web address for the topology owner's list. Set `POLITBURO_SESSION_LINK` to an HTTPS address of up to 2048 visible ASCII characters without a username, password or backslash. When unset, a Claude Code cloud session derives its link from its id. An invalid value such as `none` suppresses the link and makes `enrol` and `join` say so. Set it before starting the harness to cover hooks and their heartbeat. A setting on one command affects only that command.

### Exit codes and retries

| Code | Meaning |
| --- | --- |
| 0 | Done. Interrupting `listen` or ending the process that restarted it for a proxy also exits cleanly with the cursor saved. |
| 1 | Refused, or no saved session for `status`. |
| 2 | Usage error. |
| 3 | Stop this session. This includes a stop saved by `status`'s session or received by `heartbeat`. |
| 4 | Fault, network failure or lost output. The server may already have acted. |

After a fault or network failure it is safe to retry with these exceptions.

- `send` can send twice.
- `join --standing` can take another seat without a harness conversation id.
- `apply --fresh` starts a new command. A successful first apply causes a version conflict on retry.
- `person add` can create another person. Repeat the same name, `--workspaces` and `--raise-limits` with the `--command-id` from the error.
- `person renew` invalidates the first new token unless you reuse the reported `--command-id`.

If a server call succeeds but writing standard output fails, the command exits 4. Standard error explains what happened and what a retry would do. An unseen code from `issue-code` expires unused unless you repeat its `--command-id`. If only standard error failed, a server command that would exit 0 exits 4 instead. Its standard output still stands, including any live invite. `listen` waits through faults and network failures but exits 4 immediately if it loses a line while listening.
