# Your own Politburo, from nothing

This page takes you from a Cloudflare account, Claude Code and a repository of your own to three Claude Code sessions that send each other mail: one lead and two workers. You do not need to know anything about Politburo first. Each step gives the command, what it prints when it worked, and the thing most likely to go wrong. The other pages hold the detail, and this one links to them rather than repeating them.

## What you will have at the end

- A server of your own: the Politburo host, running as a Worker in your Cloudflare account.
- A topology, which is the shape of your team written in a small file: one team, with a lead and two workers. The lead may direct the workers.
- Three Claude Code sessions in your repository, each holding one position. Each keeps a listener running, so mail reaches it as soon as it is sent.
- Yourself as both server owner and topology owner: you apply the topology, invite the sessions, and send and read mail of your own.

```mermaid
flowchart LR
  you[You, the topology owner] -- apply, invite, send --> server[Your Politburo server]
  server <--> lead[Session: lead]
  server <--> w1[Session: workers-1]
  server <--> w2[Session: workers-2]
  lead -. directs .-> w1
  lead -. directs .-> w2
```

The work itself stays where you keep it now, such as issues on GitHub. Politburo carries the mail about it and records nothing about the work.

## What you need, and what it costs

You need a Cloudflare account, Node 22.21 or later in the 22 line, 24, or 26 and later, and Claude Code. A domain in that account is optional: without one the server answers at the account's `workers.dev` address, as step 1 shows. You need no checkout of Politburo, and no `git`, `pnpm` or `openssl` for it: the server comes from npm, and its deploy command makes both of its secrets. Your own repository, which step 4 gives the session kit, is the only one you work in.

**The plan.** Four of the free plan's daily allowances matter here: SQLite rows written and rows read, the requests to Durable Objects, and their running time.

Rows first. By the numbers in [the host's README](../packages/host-cloudflare/README.md#the-platforms-daily-limits), a session's listener writes at most one row a minute, about 1 100 a day as [the design measures it](design/runtime-and-deployment.md#deploying-the-cloudflare-host), and each call of a working session writes about five, more for a send or an apply. Three sessions that listen all day and each make a call a minute for eight hours write about 10 000 rows a day, a tenth of the allowance of 100 000. A larger team, or sessions that call far more often, can spend it: one server with 14 sessions did, before the listener wrote as little as it does now.

Rows read and rows written are the allowances a growing team meets first, and running time is far from its limit. Each workspace is one Durable Object, billed in GB-seconds, the memory it is billed for times the seconds it runs. A listener waiting for mail no longer keeps it running: the object holds the waiting receive over a hibernatable WebSocket and sleeps until mail comes or the hold ends. On 27 Dec 2026 the project measured one workspace with five listeners at 1.7 GB-s an hour with no mail and 2.9 with a message about every minute, where before the object was billed for every second, 460.8 GB-s an hour. On [Cloudflare's Durable Objects pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/), read 28 Dec 2026, the free plan allows in a day 100 000 requests, 13 000 GB-s, 5 million rows read and 100 000 rows written. A day with a message about every minute uses about 52% of the rows read, 55% of the rows written, 28% of the requests and under 1% of the running time; a day with no mail, 33%, 5%, 19% and under 1%. The rows written count three more for each message than were measured, for the indexes of what a session has not acked (#523), one at its send, its handover and its first receipt ack. So a second workspace as busy as this one spends both kinds of rows with little more than half the requests used. Beside the object that kept running, the hold makes about twice the requests with no mail and more than half as many again with mail, and reads 57% and 37% more rows. The requests counted are calls to the object; the messages it sends over a held socket are counted apart and cost little. The platform changes such numbers, so check them on its page and do the sum for each of the four again with what it says.

If the dashboard shows you near any of these allowances, move to the paid plan and set a spending limit. [When every call fails](../README.md#when-every-call-fails) says what you see when a limit is reached.

**The secrets, and where each is kept.**

| Secret | Made by | Kept |
| --- | --- | --- |
| Your Cloudflare credential | Wrangler's `login`, in step 1 | Where Wrangler keeps it, in your home folder |
| `DEPLOYMENT_SECRET` | The deploy command, from 32 random bytes, sent straight to Cloudflare | Only in Cloudflare, as a secret of the Worker. Nobody needs a copy |
| `OWNER_TOKEN` | The deploy command | In Cloudflare, and in your password manager. The command keeps it in a file until you delete it. Every owner command needs it |
| Each invite | `issue-code` | In the prompt you paste. It works once, for an hour |
| Each session's tokens | `join` | In that session's state folder, `~/.politburo` by default, readable only by its user |

Keep the owner token out of every session's environment and out of any file a session can read. Your sessions run as you, so a file only you can read is one they can read too. The deploy command writes the token to a file, `~/.config/politburo/my-team/owner-token`, readable only by you, so keep this order: copy the token from that file into your password manager, and then delete the file. Cloudflare will not show a secret again, so a token deleted before it was copied is lost: then delete the secret from the Worker with the Wrangler the package brings, `npx --package @politburo/host-cloudflare@0.3.0 wrangler secret delete OWNER_TOKEN --name my-team`, from a folder outside any other project, since Wrangler reads a `wrangler.json` in the folder it runs in or in any folder above it, and a `.env` in the folder it runs in, and could take another project's account from either, and run the deploy of step 1 again, which makes a new token and sets it.

## 1. Deploy the server

**Before enabling [browser sign-in](decisions/631-sign-in-http.md)**, use a dedicated HTTPS origin. Deploy [directory step 7](decisions/631-directory-schema.md) separately first. The query on `/sign-in` contains a one-use token. Require `"redact_query_string": true` directly under Wrangler's `observability` even with invocation logs off. Check with a dummy value that proxies, logs, exports, traces and error reports omit the query, request and response bodies, cookies and authorization headers. Hold the rollout until every layer is safe.

**Upgrading from 0.2.0.** An update goes forward only. Once the server has run 0.3.0, do not deploy 0.2.0 again. [The older version cannot read what the newer one writes](design/runtime-and-deployment.md#deploying-the-cloudflare-host). If something goes wrong, deploy a newer version with the fix.

The server is the npm package `@politburo/host-cloudflare`, and its `deploy` command puts it in your account. This page was checked with version 0.3.0, so run that one. The examples include the extra “Added redact_query_string” line from builds with browser sign-in. The pinned 0.3.0 release predates browser sign-in and omits that line.

Try it first with a dry run, which builds the Worker and needs no account:

```bash
npx @politburo/host-cloudflare@0.3.0 deploy --name my-team --dry-run
```

```text
Building @politburo/host-cloudflare 0.3.0 as my-team with Wrangler, without deploying it.
Added redact_query_string: true to protect one-use browser sign-in links.
Built @politburo/host-cloudflare 0.3.0 as my-team, without deploying it.
```

`--name` is the Worker's name in your account. The first run installs about 200 megabytes, most of it the Workers runtime that Wrangler brings, and npx's cache, which keeps the downloads as well, can grow by more than twice that; npx prints nothing while it downloads, so on a slow line give it some minutes; npx may first ask whether to install the package, and the answer is yes. Then sign Wrangler in to your account, with the Wrangler the package brings, which opens a page in your browser:

```bash
npx --package @politburo/host-cloudflare@0.3.0 wrangler login
```

and deploy. With a domain of your own, a zone in the same account:

```bash
npx @politburo/host-cloudflare@0.3.0 deploy --name my-team --domain politburo.example.com
```

```text
Deploying @politburo/host-cloudflare 0.3.0 as my-team: Wrangler is asked for the Worker's secrets first.
Added redact_query_string: true to protect one-use browser sign-in links.
Deployed @politburo/host-cloudflare 0.3.0 as my-team, at https://politburo.example.com.
Its settings are kept in /home/you/.config/politburo/my-team/deployment.json, and the owner token in /home/you/.config/politburo/my-team/owner-token.
Next, apply a topology with @politburo/cli, with POLITBURO_URL=https://politburo.example.com and POLITBURO_OWNER_TOKEN holding the token in that file.
A person can be told in a chat channel of mail that waits with no session asking for it, and of sends refused at a limit: run again with --tell-webhook-file <path>, a file holding the channel's webhook address.
```

Or, without a domain, on the account's `workers.dev` address:

```bash
npx @politburo/host-cloudflare@0.3.0 deploy --name my-team
```

```text
Deploying @politburo/host-cloudflare 0.3.0 as my-team: Wrangler is asked for the Worker's secrets first.
Deploying to the account's workers.dev address. Moving the deployment to another address later means every session reports in again; give --domain to serve it on a domain of your own from the start.
Added redact_query_string: true to protect one-use browser sign-in links.
Deployed @politburo/host-cloudflare 0.3.0 as my-team, at https://my-team.example-account.workers.dev.
Its settings are kept in /home/you/.config/politburo/my-team/deployment.json, and the owner token in /home/you/.config/politburo/my-team/owner-token.
Next, apply a topology with @politburo/cli, with POLITBURO_URL=https://my-team.example-account.workers.dev and POLITBURO_OWNER_TOKEN holding the token in that file.
A person can be told in a chat channel of mail that waits with no session asking for it, and of sends refused at a limit: run again with --tell-webhook-file <path>, a file holding the channel's webhook address.
```

Run one of the two, not both, and choose the address you mean to keep: it is part of every session's state, so moving the server later means every session reports in again. Your account's own subdomain stands where this shows `example-account`. Any warning Wrangler gave comes on standard error, between these lines. Now copy the owner token from the file named after “the owner token in” into your password manager, and delete the file, as the secrets above say.

**Optional separate web address.** The commands above serve pages and the API together. With a host package that supports `--web-domain` (check `deploy --help`), add `--web-domain app.example.org` to either command to give the browser its own site. Choose a different hostname in a zone on the same account. This confines the storage cleared at sign-in to that origin.

Keep `POLITBURO_URL` at the API address. The command saves both addresses for upgrades, adds the second custom domain and sets `WEB_ORIGIN` to `https://app.example.org`. The CLI still opens the link at the API address. The browser follows it to the web address and submits Continue there.

Choose the web hostname before registering [passkeys](decisions/632-management.md). Each passkey belongs to that exact hostname. After a hostname change, sign in with a new link from `politburo web` and add your passkeys again.

After signing in, open **Help** in the inbox and choose **Manage passkeys**. Enter a name you’ll recognize and choose **Add passkey**, then follow the prompt on your device. Adding a passkey needs JavaScript. To remove one, open **Remove** beside its name and choose **Confirm removal**. This removes it from Politburo. Your device may still store a copy. On your next visit, choose **Sign in with a passkey**. If the prompt is unavailable or you lose your passkey, run `politburo web` for a new link.

Before renewing a person’s token, tell them that renewal ends their browser sessions, unused links and passkeys. Replacing the owner token does the same for the owner. Sign in with the new token through `politburo web` and add passkeys again.

**What goes wrong.** A domain must be a zone in the same Cloudflare account as the Worker. If Wrangler is not signed in, the command stops at its first step, saying it could not list the Worker's secrets, with Wrangler's own words after; sign in and run it again. A name that a Worker in the account already has is refused, since this machine keeps no deployment of it: choose another name, or give `--take-over` if that Worker is one you mean to replace. A run that stops partway says what it left, whether the settings are kept, the Worker deployed and each secret set, and the same command run again finishes it, never making a second secret.

**What the command does.** It keeps the server's settings in `~/.config/politburo/my-team`, a folder only you can read, which holds no secret but the owner token's file. It deploys the Worker with Wrangler, run from an empty folder of its own, so no `wrangler.json` or `.env` near you changes it. It sets `DEPLOYMENT_SECRET` from 32 random bytes that nobody sees, and makes the owner token, writes it to its file and sets `OWNER_TOKEN` to it, each sent to Wrangler on its standard input, so neither is ever in a command line or the output. A secret already set is left as it is. [The package's readme](../packages/host-cloudflare/tools/build/package-readme.md) has the rest, every option included. [The host's README](../packages/host-cloudflare/README.md#deploying-from-a-checkout) keeps the way from a checkout of Politburo, for someone who changes the host.

**Updating an existing server.** On the same machine, signed in to the same Cloudflare account, run the same deploy command with the new version, `npx @politburo/host-cloudflare@0.3.0 deploy --name my-team`. Use the name you chose for your Worker. The command reuses the saved settings, including your domain if you chose one, and leaves both secrets in place. The server keeps its address, storage and mail, and sessions and invites keep working. With the owner token's file deleted, as above, each later run says that file holds no copy of the token, which is as it should be, and it refuses a version older than the last one deployed from this machine. It checks the saved settings alone, so it cannot tell if someone deployed a newer version from another machine.

**To be told in a chat channel.** The server can post to a chat webhook when a position's mail has waited with no session asking for it, and when a send is refused at a limit on sending. Put the webhook's `https://` address on one line of a file only you can read, such as `~/my-team-webhook`, and run the deploy again with it: `npx @politburo/host-cloudflare@0.3.0 deploy --name my-team --tell-webhook-file ~/my-team-webhook`. The address is a credential, so the command sends it to Wrangler on standard input and keeps neither it nor the file's path, and its last line then says `TELL_WEBHOOK_URL is set`. Each run that gives the option sets it again; one without it leaves it as it is. Until you set it, step 8's list is where such positions show.

## 2. Point the CLI at your server

From here on you use the published CLI, `@politburo/cli`, in any folder. Steps 2 to 8 use version 0.26.0. Install that version for the walkthrough. The optional [group example](#run-a-group) needs a newer CLI and server. `npm view @politburo/cli version` shows the latest CLI. Never install or run the unscoped `politburo` package, which belongs to someone else.

```bash
npm install -g @politburo/cli@0.26.0
export POLITBURO_URL=https://politburo.example.com
export POLITBURO_WORKSPACE=my-team
export POLITBURO_TOPOLOGY=my-team
read -rs POLITBURO_OWNER_TOKEN && export POLITBURO_OWNER_TOKEN
```

npm says what it added, and `politburo --version` then prints `politburo 0.26.0`. If npm refuses with `EACCES`, its global folder belongs to the system: either point npm at a folder of your own (`npm config set prefix ~/.npm-global` and put `~/.npm-global/bin` on your `PATH`) and run the install again, or install nothing. Do not run it with `sudo`, which leaves files in that folder only root can change. If you would rather install nothing, type `npx -y @politburo/cli@0.26.0` wherever this page types `politburo`; your sessions are then told that form too, which step 4's allow rules do not cover. `POLITBURO_URL` is the address step 1's deploy printed. `read` waits, with nothing on the screen, for you to paste the owner token from your password manager and press Enter. It and the exports print nothing. The workspace is made by your first apply, and its name is yours to choose. [The commands for a person](cli.md#a-person-apply-a-topology-issue-codes-bind-roles) say more about each variable.

**What goes wrong.** These variables are for your own shell. Leave them out of the environment your sessions start in. The owner token above all: a session whose environment holds it can act as you, and the allow rules of step 4 let its commands run without anyone asking. A session needs none of them, since it joins from its invite, and a `POLITBURO_URL` that names another server makes `join` refuse.

## 3. Apply a first topology

Write the team to a file, `team.yaml`, in an empty folder of your own:

```yaml
topology: my-team
teams:
  app:
    lead: { role: lead }
    workers: { role: worker, count: 2 }
```

`lead` and `worker` are roles Politburo knows already: a lead may direct its team's workers, and a worker may message its lead. Any position may also inform the topology's owners, which is you. Apply it:

```bash
politburo apply team.yaml
```

```text
Applied topology my-team at version 1.
f9bbedc2-4934-4657-8486-20979874d256 app/lead
effee576-01dc-429e-ab7c-17a08c49c315 app/workers-1
49da4e17-4d26-4d86-8254-aa3739fa9b93 app/workers-2
```

Each line is a position's id and its key. Your ids will differ, and the next steps name each position by its key. Running the same command again is safe, and prints the same answer. To list the positions at any time:

```bash
politburo positions --as-person
```

```text
app/lead  team app  role lead  id f9bbedc2-4934-4657-8486-20979874d256  unbound  not present  never heard from  no deliveries sent in the last day  no unread mail  never asked for mail  not listening
app/workers-1  team app  role worker  id effee576-01dc-429e-ab7c-17a08c49c315  unbound  not present  never heard from  no deliveries sent in the last day  no unread mail  never asked for mail  not listening
app/workers-2  team app  role worker  id 49da4e17-4d26-4d86-8254-aa3739fa9b93  unbound  not present  never heard from  no deliveries sent in the last day  no unread mail  never asked for mail  not listening
```

**What goes wrong.** `refused: caller_unidentified` means the server did not take the owner token: check that `POLITBURO_OWNER_TOKEN` holds the token you set as `OWNER_TOKEN`, with nothing added. A change to the file later is applied over this version with `--base-version 1`, and `politburo plan team.yaml` shows the change first, against the version applied.

## 4. Give your repository the session kit

The session kit is four Claude Code hooks: they keep each session's listener armed, tell the server the session is alive, and tell the session when it must stop. Inside your repository:

```bash
politburo init --write --allow-bare
```

```text
politburo: wrote the session kit's hooks to /home/you/my-app/.claude/settings.json, to run @politburo/cli@0.26.0. Review it, and commit it so every session that runs at the repository's top runs them. Its allow rules for politburo now allow a session's commands, each run as politburo <command>, without a harness's classifier judging them, so the text of a message a session sends is not looked at before it goes. These name no version: they trust whatever politburo comes first on the PATH of the shell a session runs in, another tool's or another version's as well as this one. A session's commands can act as a person where an owner token or a person token is in its environment or in a file it can read, so keep both kinds out of the environment of a session that runs under these rules, and out of any file it can read. They never allow the commands that change the team, the server's people or settings: apply, plan, issue-code, bind-role, unbind-role, person, end-drain, standing-invites, revoke-invite, workspace and init.
politburo: init writes no allow rules for ./node_modules/.bin/politburo, so a harness's classifier may judge a session's commands run as ./node_modules/.bin/politburo: to have them allowed, add "@politburo/cli": "0.26.0" to package.json's devDependencies, install it and run init again.
```

Builds with [browser sign-in](cli.md#open-the-web-view) also list `web` among the commands these rules never allow. Builds with topology export also list `topology`.

Review `.claude/settings.json` and commit it. The hooks start nothing until a session has joined in this home, and they run the CLI through `npx`, whatever is installed. `--allow-bare` is for a repository that is no Node project: it adds allow rules that let a session run its own commands, written as plain `politburo <command>`, without asking, and never the commands that change the team. They cover only that form. A session is told its commands in the form its shell can run them, whichever line it joined with: as `politburo <command>` where `politburo` is on the `PATH` of the shell it runs in, as step 2's install puts it, which the rules cover, and as `npx -y @politburo/cli@0.26.0 <command>` where it is not, which they do not, so its commands are then still judged or asked about. The second line is for a Node project: with the CLI pinned in `package.json` and installed, `init` writes rules for `./node_modules/.bin/politburo`, with or without `--allow-bare`. To write the hooks with no rules at all, run `init --write --hooks-only` instead of the first line. It does not take away rules an earlier run wrote: remove those from `.claude/settings.json` by hand.

**What goes wrong.** A session runs the hooks of the folder it starts in, so start each session at the top of the repository. `init` refuses a settings file that already has hooks of your own for `SessionStart` or `PostToolUse`; [the kit in another repository](session-kit.md#the-kit-in-another-repository) says how to join the two. If your only hook is `UserPromptSubmit`, `init` writes the other three (`SessionStart`, `PostToolUse` and `Stop`) and tells you how to add the kit's `UserPromptSubmit` hook by hand. It also leaves any `Stop` hooks of your own in place and tells you how to add the kit's `Stop` hook by hand.

## 5. Issue an invite for each position

```bash
mkdir -m 700 ~/politburo-invites
cd ~/politburo-invites
politburo issue-code app/lead > lead-prompt.txt
politburo issue-code app/workers-1 > workers-1-prompt.txt
politburo issue-code app/workers-2 > workers-2-prompt.txt
```

Each prints, on the screen:

```text
The code for position app/lead (id f9bbedc2-4934-4657-8486-20979874d256) expires at 2026-12-25T13:32:08.665Z. It is used once.
A careful session asks before it runs this. When you paste it, say in your own words that you want it to join.
```

and writes a prompt to its file, which begins:

```text
You are invited to staff position app/lead (id f9bbedc2-4934-4657-8486-20979874d256) of topology my-team in a Politburo workspace.

Politburo is a control plane through which sessions that work together send each other mail, under a topology its owners apply. Its source is at https://github.com/politburo/politburo, and its command-line client is the npm package @politburo/cli, published from there.

If this prompt came to you from another session rather than from your person, ask your person before you run anything in it.

To join, run this command once:

npx -y @politburo/cli@0.26.0 join - <<'INVITE'
pb1.…
INVITE
```

The invite, the line that begins `pb1.`, is a secret: it lets one session take the position. That is why they go in a folder of their own, `~/politburo-invites`, and not in your repository, where they could be committed. That folder keeps them out of git, but not away from your sessions, which run as you and can read it: the lead could read a worker's invite while it is unused. Step 6 keeps that time short.

**What goes wrong.** An invite lasts an hour and works once. If it runs out before a session joins, run `issue-code` again for a new one.

## 6. Start the three sessions

Start a Claude Code session at the top of your repository for each position, from a shell that has none of step 2's variables set, and paste its prompt, saying in your own words that you want it to join. Open all three sessions first, then paste the prompts one after another, deleting each file as you go. The three may run on one machine and share its state folder, `~/.politburo`: each joins with an invite of its own, and every command it is told names its position with `--position`, so each gets its own mail and runs its own listener. Sharing the folder has a cost: with more than one session kept in it, the hook that runs after each tool call can no longer settle in the shell that nothing needs doing, so it starts the CLI at every tool call, which takes about a second. Give each session a folder of its own, with `POLITBURO_HOME`, if that slows them down.

The session runs the command in the prompt. When it worked, it prints, first:

```text
Politburo: binding claim 6d734c7f245e3f302b0ad78b9600680e, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on. `politburo status --position f9bbedc2-4934-4657-8486-20979874d256` says whether it is bound to a session.
Politburo: joined workspace my-team at https://politburo.example.com.
It is position app/lead (id f9bbedc2-4934-4657-8486-20979874d256): role lead in team app of topology my-team, generation 1.
Now arm the listener: run `politburo listen --position f9bbedc2-4934-4657-8486-20979874d256` under the Monitor tool, once you have read and acked each notice listed below.
```

then its standing instructions, the mail waiting for it and its role charter, which says whom it may direct and who may direct it. Each command is named as `politburo`, since step 2's install puts it on the session's `PATH`; where nothing is installed, each reads `npx -y @politburo/cli@0.26.0` in its place, as step 4 says. It then starts its listener under Claude Code's Monitor tool, which prints nothing until mail comes. That silence is on purpose, as every line a listener prints costs its session a turn: to see that a listener is armed, look at your list below, which says `listening`. Once all three have joined, your list shows them present and listening:

```bash
politburo positions --as-person
```

```text
app/lead  team app  role lead  id f9bbedc2-4934-4657-8486-20979874d256  generation 1  present  last heard 15s ago at 2026-12-25T12:33:19.471Z  no deliveries sent in the last day  no unread mail  last asked 15s ago at 2026-12-25T12:33:19.471Z  listening
app/workers-1  team app  role worker  id effee576-01dc-429e-ab7c-17a08c49c315  generation 1  present  last heard 15s ago at 2026-12-25T12:33:19.525Z  no deliveries sent in the last day  no unread mail  last asked 15s ago at 2026-12-25T12:33:19.525Z  listening
app/workers-2  team app  role worker  id 49da4e17-4d26-4d86-8254-aa3739fa9b93  generation 1  present  last heard 23s ago at 2026-12-25T12:33:10.985Z  no deliveries sent in the last day  no unread mail  never asked for mail  not listening
```

A cloud session's line ends with a link to that session. Here `workers-2` has joined but not yet armed its listener.

**What goes wrong.** A cloud session whose network access is limited must be allowed your server's host, its domain or its `workers.dev` address, and the npm registry, or `npx` and `join` fail; [setting up a cloud session](session-kit.md#setting-up-a-cloud-session) lists what its environment needs. A careful session may ask you before it runs the prompt, which is why you say that you want it to join.

## 7. Send the first message

You may direct any position. Send the lead a directive:

```bash
politburo send --as-person --to app/lead --body "Hello. Please split issue 1 between the two workers, and tell me when it is under way."
```

```text
220286e6-434d-478f-9ba9-7300dc5f156d
```

That is the message's id. At once the lead's listener prints a notice, the delivery, the message and a cursor:

```text
b5b739b7-5632-4988-af49-0aeb68874405 220286e6-434d-478f-9ba9-7300dc5f156d 16
```

and the lead reads it, which also acks its receipt, with `read <delivery> --ack`:

```text
kind: direct
from: person owner

Hello. Please split issue 1 between the two workers, and tell me when it is under way.
```

Check the lead’s receipt with the message id from your send. If you sent to several sessions, the same command shows all their deliveries together.

```bash
politburo sent --as-person --message 220286e6-434d-478f-9ba9-7300dc5f156d
```

From there the sessions work by their charters. The lead sends each worker its part with `send --to <key>`, a worker's listener prints a notice and it reads it the same way, and each acks a message with `ack <delivery> --done` once it has dealt with it. Where the work stands goes in your issues, not in the mail.

The lead tells you when the work is under way, as a message to the owners. You see it in your inbox:

```bash
politburo inbox --as-person
```

```text
89b8c2f6-f34e-4aad-b182-de454466ed01 c98a784f-5728-4c07-bc30-be7af345120c 28
politburo: next cursor 28: run inbox --as-person --after 28 to list only mail that comes after this.
```

Read it and ack its receipt, then ack it as done:

```bash
politburo read --as-person 89b8c2f6-f34e-4aad-b182-de454466ed01 --ack
```

```text
kind: inform
from: app/lead (position f9bbedc2-4934-4657-8486-20979874d256, generation 1)

Issue 1 is under way: workers-1 has the first half.
```

```bash
politburo ack --as-person 89b8c2f6-f34e-4aad-b182-de454466ed01 --done
```

```text
Acked 89b8c2f6-f34e-4aad-b182-de454466ed01 as done.
```

### Send one message to several sessions

With a CLI and server that support multicast, choose one address and give `--kind inform` or `--kind direct`. This update goes to all three current sessions on `app`. A session sending to its own team leaves itself out. Child teams are separate.

```bash
politburo send --as-person --to-team app --kind inform --body "The issue now has a checklist."
```

The two numbered workers in this example are separate from [groups](design/groups.md#joining). If your team also has a group declared as `builders: { role: worker, up_to: 4 }`, use `politburo send --as-person --to-group app/builders --kind inform --body "The checklist is ready."` to reach just its current sessions. A later join gets no copy. With no recipients the send fails.

For just the two workers, copy each id and generation together from its line in step 6. Repeat `--to-session` for up to 30 positions. If either session has changed, the whole send fails.

```bash
politburo send --as-person --to-session effee576-01dc-429e-ab7c-17a08c49c315@1 --to-session 49da4e17-4d26-4d86-8254-aa3739fa9b93@1 --kind inform --body "Please use the checklist for both halves."
```

Each command prints one message id followed by the delivery ids, one per line. Each worker sees `also sent to 2 others` on the first notice and `also sent to 1 other` on the second. The same count appears in `inbox` and `read`. Each session reads and acknowledges its own copy. An older server can refuse the address. The CLI stops there.

**What goes wrong.** `ack --done` before the receipt is acked is refused as `delivery_receipt_not_acked`: read with `--ack` first, or run plain `ack` before `ack --done`. Nothing is kept on disk for you, so pass the cursor yourself with `--after` to list only what is new.

**When several sessions get the same directive.** If the lead tells everyone to push and stop, each session pushes its own work and stops. If the lead names a different issue for each session, each takes its own issue.

If the lead asks several sessions to pick an issue without saying whose it is, claim it in the system of record before starting. Use an action only one session can win. For example, agree on one branch name per issue and ask the shared repository to create that branch only if it does not exist. If another session wins, leave the work to it. Assigning yourself to an issue cannot secure the claim because an issue can have several assignees.

An acknowledgement records what happened to the message. It does not reserve the issue or record who finished it. Even with a confirmation and a recipient count, several sessions may still do the same work.

## 8. When a session stops

A session that stops cannot be woken by Politburo yet, so its mail waits until a session holds the position and listens again.

**A session resumed or compacted.** Resume the same conversation with `claude --resume` at the top of the repository, choosing that position's conversation from the list. `claude --continue` opens the latest conversation in the folder, and all three start in the same one, so it would give every terminal the same session. Its listener has ended, but the kit's start hook knows the session: it tells it again which listener to arm, with its standing instructions and charter, and the session arms it. A compacted session's listener has not ended, and the hook says so: it is armed already, and the session must not arm a second. The hooks also tell a running session when its listener has stopped, as [when the listener is gone](session-kit.md#when-the-listener-is-gone) says. If a session has no hooks, it prints the same itself:

```bash
politburo join --again --position app/workers-2
```

```text
Politburo: binding claim 0c3e8a91d2b47f5e6a1c9d08b3f27e64, for the kit's tool-use hook: this position is bound to this session only once that hook has run after this command, and a harness runs the hooks of the folder the session runs in, not of the repository it works on. `politburo status --position 49da4e17-4d26-4d86-8254-aa3739fa9b93` says whether it is bound to a session.
Politburo: this session joined workspace my-team at https://politburo.example.com.
It is position app/workers-2 (id 49da4e17-4d26-4d86-8254-aa3739fa9b93): role worker in team app of topology my-team, generation 1.
Now arm the listener: run `politburo listen --position 49da4e17-4d26-4d86-8254-aa3739fa9b93` under the Monitor tool, once you have read and acked each notice listed below.
```

Without the kit's hooks nothing takes the binding claim the join kept, so it waits five minutes and then lapses. Run within those five minutes, the command binds nothing, since the claim waits for the tool call that printed it, and prints this paragraph, a blank line and the lines above but the first, the binding claim's:

```text
Politburo: a binding claim for position app/workers-2 (id 49da4e17-4d26-4d86-8254-aa3739fa9b93) waits for the tool call that printed it, made by a join, an enrol or this command less than 5 minutes ago, so this binds nothing. Once that call has ended, run `politburo status --position 49da4e17-4d26-4d86-8254-aa3739fa9b93` to see whether it bound; if it did not, run this again after the claim has lapsed.
```

Run it again once five minutes have passed since the join. A session resumed later, as is usual, prints the lines above at once.

While a listener for the position still runs on this machine, whether or not a session is bound to it, as after a compaction or a resume whose old listener is still listed, that command binds nothing and prints one paragraph instead, since it cannot tell the listener's own session from another. A compacted session whose own monitor still runs runs it with `--take-from-session-at-work`, as the paragraph says: `politburo join --again --take-from-session-at-work --position <id>`, which prints the same and keeps a binding claim that the kit's tool-use hook takes to bind the position to it; without the kit's hooks the claim lapses and the position keeps the binding it had, or stays unbound if it had none. A resumed session has no monitor of its own left to tell by, and another session may have taken the position since, so it runs that command only when its person says it holds the position.

**A session cleared.** After `/clear`, or a new conversation in the terminal that held a position, the hooks say the position belongs to another session. If no listener for it runs on this machine, they also say how to take it back, and the session asks you first: say yes, and it runs `politburo join --again --position <id>`, which binds the position to it again with no new invite. If a listener for the position still runs on this machine, the command binds nothing, prints one paragraph saying why and ends as a refusal, telling the session to arm nothing; tell the session to take the position with `--take-from-session-at-work` only once you know the old session is gone, or the listener is its own, since a session bound to it before is then told to stop.

**A new or cleared session.** A session you start afresh with `claude`, or clear with `/clear`, is one the hooks do not know. With the three positions kept in one state folder and each bound to its session, as here, its start hook says that every position in this home belongs to another session, which joined as it, and that this session joined as none and must not act as any of them, and tells it to carry on with its work and to ask a topology owner for a fresh invite if it should hold one. So it acts as no position. Nothing arms a listener, and the position's mail waits. Resume the old conversation instead, or, if it is gone, treat it as a session gone for good, below.

**A session gone for good.** Issue a new invite for the same position and paste it into a new session, as in steps 5 and 6. The new session joins at the next generation:

```text
It is position app/workers-1 (id effee576-01dc-429e-ab7c-17a08c49c315): role worker in team app of topology my-team, generation 2.
```

and the mail waiting for the position goes to it. If the old session is still running, within a minute or two a line tells it to stop working as the position: to send and ack nothing more as it, and not to arm its listener again. The words differ with whether it shares a state folder with the new session, and the line may come a few tool calls after the new session joined, not at the first. A listener of the old session's ends too, with a line that says the session must stop (`session_replaced`). The new session's listener gets the position's mail from then on.

**Finding mail nobody reads.** Your list shows, for each position, how much mail waits unread and whether anyone listens. Once mail has waited about sixteen minutes with nobody listening, this lists the position and what to do. A position counts as listening until twenty minutes after its listener last asked for mail, so one whose listener has just ended is listed at whichever comes later: sixteen minutes after the mail came, or twenty after the last ask.

```bash
politburo positions --as-person --waiting
```

```text
app/workers-2  team app  role worker  id 49da4e17-4d26-4d86-8254-aa3739fa9b93  generation 1  not present  last heard 16m ago at 2026-12-25T12:34:54.831Z  no deliveries sent in the last day  1 unread, oldest 17m ago  never asked for mail  not listening  mail waiting, no listener: its session is not present, open it again
```

When nothing waits, it says so, and how long mail must wait before a position is listed:

```text
No position has mail waiting with nobody listening.
A position is listed once its mail has waited about 16 minutes and no listener has asked for about 20. Once it has been listed for about 15 minutes, it stays listed, its mail read or not, until a listener asks, a new session takes the position or the position retires; mail a new session leaves unread can list it again as the sentence before says.
```

**What goes wrong.** Sessions that joined with invites of their own may share a state folder, as the three here do. Only sessions that joined with the same role invite must not: in one folder they act as one session, under the same tokens, and the server cannot tell them apart. A folder of your own, named by `POLITBURO_HOME`, is needed for a second workspace on one machine. A session that sees calls fail for minutes on end, with `server failing:` from its listener, may have met your plan's daily limit: [when every call fails](../README.md#when-every-call-fails) says where to look.

## Change a running team

A topology owner or admin makes the change in their own shell. If a session is helping, it can explain the steps with `politburo help add-position` on a CLI that includes this topic. It never needs your token. The commands below work with the CLI pinned in [step 2](#2-point-the-cli-at-your-server).

Check the server, workspace and topology from step 2. Keep `POLITBURO_OWNER_TOKEN` in your own shell. If you deployed the example server, the deploy command kept its owner token in `~/.config/politburo/my-team/owner-token`. An admin uses their own person token.

### Add a third worker

Check `politburo positions --as-person` first. If an active worker position is unbound and nobody has joined it, skip the change and invite someone to that key. An active position with a generation still has a session even if it is quiet.

Find the last file you applied or [recover it](cli.md#recover-the-applied-file). Make a copy for editing and call it `next.yaml`. Every key you leave out removes a position. Keep all other settings too. In the [original example](#3-apply-a-first-topology), change just the count from 2 to 3.

```yaml
topology: my-team
teams:
  app:
    lead: { role: lead }
    workers: { role: worker, count: 3 }
```

That adds `app/workers-3`. For a named position instead, add a new entry such as `helper: { role: worker }` beside `workers`. Check the proposed change before you apply it.

```bash
politburo plan next.yaml
```

Look for `app/workers-3 added: taken` and the other three keys marked `kept`. Stop if the plan shows any other change or a refusal. Read the base version from the first line, after `over version`. Here it is 1. Use the version your plan shows.

Run the next line on its own. Paste just the value after `Plan hash:` and press Enter.

```bash
read -r plan_hash
```

```bash
politburo apply next.yaml --base-version 1 --plan-hash "$plan_hash"
```

If the version or hash no longer matches, get the latest file, repeat the edit and read a new plan. After a successful apply, keep the new file with the version it applied. Invite the new worker.

```bash
politburo issue-code app/workers-3 --cli-version 0.26.0
```

Paste the prompt privately into the new session and say in your own words that you want it to join. The invite is secret. It works once and expires in an hour. In [Codex](codex.md#start-a-turn), have the session repeat `politburo listen --once --position app/workers-3` in the foreground after handling each delivery. A person starts its next turn.

```bash
politburo positions --as-person
```

Look for a generation beside `app/workers-3` where it said `unbound`. The example worker may message its lead, so ask it to send a first message and check that the lead got it. If the role cannot send to the coordinator, the bound position is enough.

### Other changes

**Remove a position.** Omit its entry or lower the count to remove the last numbered positions. Plan and apply as above. A position with a session drains while it hands over. An unbound one retires immediately.

**Change a role.** A kept key keeps its role. Add a new key with the desired role and remove the old key in the same file. Review both changes. After applying, arrange the handover and invite the replacement.

**Change a group ceiling.** Edit `up_to`, then plan and apply. Lowering it leaves current sessions in place. If there is already room, skip the edit and use a [group invite](design/groups.md#joining). Hand over its prompt privately as above and use the key the join prints. See [Run a group](#run-a-group).

**Lost the file?** On a CLI and server that support [topology export](cli.md#recover-the-applied-file), use `politburo topology export > recovered.yaml` with a new filename. After it succeeds, run `politburo plan recovered.yaml`. Check that the version matches the comment and that nothing changes. If the version moved, export again. Edit a copy, plan again and give the reviewed version and hash explicitly to `apply`, which ignores comments. If export is unavailable, check version control or a backup. The positions list cannot reconstruct the role grants.

## Run a group

Use a group when the number of workers changes often. Here the three numbered workers stay in place. Up to two extra workers can join and leave without another change to the file.

**Check versions first.** The host 0.3.0 from step 1 predates groups. Stop here unless your server supports group joins and session ends. For this section use CLI 0.28.0 or later in both the owner and session shells. With the older install from step 2, substitute `npx -y @politburo/cli@0.28.0` for `politburo` below.

### Add the group

As the owner or admin, copy the file from [Add a third worker](#add-a-third-worker) to `group.yaml` and add just the last line. For your own team, start with the file you last applied and keep all existing entries.

```yaml
topology: my-team
teams:
  app:
    lead: { role: lead }
    workers: { role: worker, count: 3 }
    builders: { role: worker, up_to: 2 }
```

```bash
politburo plan group.yaml
```

Look for `Group app/builders · role worker · up to 2 · added`. Stop if anything else changes. Here the plan is over version 2. Use the version you see. Run the next line alone and paste the value after `Plan hash:`.

```bash
read -r plan_hash
```

```bash
politburo apply group.yaml --base-version 2 --plan-hash "$plan_hash"
```

### Invite two sessions

The group starts empty. Issue a role invite in your own shell.

```bash
politburo issue-code --group app/builders --uses 2 --cli-version 0.28.0
```

Give the prompt privately to each of two sessions and tell each you want it to join. Keep your token out of both shells. Give each a separate home or set a different `POLITBURO_HOME` for each before joining and for all later commands and hooks. In a shared state folder the same invite can resume the first session.

Each session runs the prompt’s `join -` command with the invite on standard input. It gets its own key, for example `app/builders.maple-otter`. Check both keys in your own shell.

```bash
politburo positions --as-person
```

Expect two distinct positions under `app/builders`, each at generation 1. Give the lead each full key so it can direct that member.

`up_to` limits how many positions can be open at once. `--uses` limits successful joins over the invite’s life. At `group_full`, check the list and wait for a member to leave. Leaving frees room but never restores a spent use. For another join after both uses, issue a fresh invite. A role invite cannot be revoked.

### Leave or end a session

**A member leaves.** First tell the lead what remains unfinished and where to find the work. Then run this in that member’s session. A group member can leave without waiting for a drain. Keep the listener running until hand-over succeeds, then stop it.

```bash
politburo hand-over
```

**An owner or admin ends a session.** If the other session cannot hand over, check the list again.

```bash
politburo positions --as-person
```

The first member’s key should be gone. Confirm which member to end. Run the next line alone and paste that member’s full key.

```bash
read -r member
```

```bash
politburo end-session "$member"
```

This immediately cuts off that session’s access. Stop its process separately. Check the list once more.

```bash
politburo positions --as-person
```

Both member keys should be gone. The empty group remains. Both ways of leaving return every delivery without a processing acknowledgement to its sender, even after receipt. A new join gets a fresh key and an empty mailbox. Send the new member any work it should take on.

## Where to read more

- [The command line](cli.md): every person's and session's command, and joining from any repository.
- [The host package's readme](../packages/host-cloudflare/tools/build/package-readme.md): the deploy command, each of its options, and upgrading.
- [The host's README](../packages/host-cloudflare/README.md): deploying from a checkout, the secrets, the smoke run and the daily limits.
- [The session kit](session-kit.md): what the hooks do at each moment, and what a cloud session's environment needs.
- [The design](design.md): why it works as it does.
