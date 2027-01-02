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

The command line runs from source with no build step, on the Node versions `engines` admits (22.21 or later in the 22 line, 24, or 26 and later). After `pnpm install`, run it as `node packages/cli/src/main.ts <command>`; `help` lists every command and its options. The examples below call that `politburo`, as with `alias politburo="node $PWD/packages/cli/src/main.ts"`.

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

## Environment

Run `politburo help environment` for settings, saved state and exit codes.

```text
State is kept in POLITBURO_HOME, else ~/.politburo.

A session's calls carry its web address, for a topology owner's list: from
POLITBURO_SESSION_LINK, an https:// address of visible ASCII, at most
2048 characters, with no user name, password or backslash, else, in a Claude Code cloud session, the address its
id gives. Set it to a value that does not check, such as none, to send
none; enrol and join then say so in one line. Set it in the environment
the session's harness starts with: where a repository has the session
kit's hooks, they and the heartbeat they start call too, and a setting
on one command covers that command alone.

Exit codes: 0 done, 1 refused, 2 usage error, 3 this session must stop,
4 a fault or network failure (running the command again is safe, except
send, which may then send the message twice, join --standing where the
harness gives no conversation id, which may then take a second seat,
apply --fresh, a new
command each run, which is refused as a version conflict if the first was
applied, person add, which adds a second person unless run again with
the same name, --workspaces and --raise-limits and the --command-id its
failure names, and person renew,
which renews again, ending the token the first run made, unless run again
with the --command-id its failure names). 4 also ends every
command that calls the server when a call that succeeded could not be
written to standard output, and standard error then says what the call
did, and what running it again does where that matters; issue-code has
then issued a code no one saw, which lapses unused unless it is run again
with the same --command-id. Such a command that would end with 0 ends with
4 when a line it wrote to standard error was lost; what it printed on
standard output then stands, and an invite issue-code printed is live. listen ends with 0 when interrupted or when the process that
started it again for a proxy ends, its cursor kept, and with 4 at once when
a line it writes while it goes on listening is lost; it waits out faults
and network failures instead of ending. status ends with 1 when no session
is kept, and with 3 when the one kept was told to
stop, as a heartbeat that is told to stop does.
```
