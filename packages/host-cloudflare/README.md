# @politburo/host-cloudflare

The Cloudflare host for Politburo: a Worker that routes each request to its workspace, and one Durable Object per workspace with its built-in SQLite. The design is in [docs/design/runtime-and-deployment.md](../../docs/design/runtime-and-deployment.md), under "Runtime and deployment".

- `src/` is the Worker. Its tests run in Cloudflare's Workers runtime, locally, with no account.
- `wrangler.jsonc` is the Worker as the tests run it. It holds no detail of any deployment.
- `wrangler.deploy.example.jsonc` is an example of a deployment's own configuration, which lives outside this repository.
- `tools/smoke/` is the smoke run: the minimum version end to end over HTTP against a running Worker.
- `tools/suite/` is the release suite: what a team relies on, checked over HTTP against a running Worker.
- `tools/packed/` runs the release suite against the packed package: installed from its tarball, served on this machine.

## Deploying from a checkout

A server of your own is one command, from the published package: `npx @politburo/host-cloudflare@<version> deploy --name <worker>` keeps the deployment's settings, deploys the Worker and sets both of its secrets. [Your own Politburo](../../docs/your-own.md) walks through it, and [the package's readme](tools/build/package-readme.md) has its options. This section is the way from a checkout of this repository, for someone who changes the host and deploys what they changed; the smoke run below needs a checkout either way.

A deployment needs a Cloudflare account and a credential for it that Wrangler can use: `wrangler login`, or an API token in `CLOUDFLARE_API_TOKEN` (with `CLOUDFLARE_ACCOUNT_ID` when the token reaches more than one account). Wrangler is a development dependency of this package, pinned, so `pnpm install --frozen-lockfile` at the root installs it. Every command below runs from the root of a checkout.

Wrangler loads `.env` and `.env.local` from the folder it runs in into its environment, so a credential may be kept in `packages/host-cloudflare/.env`. The repository ignores `.env`, `.env.*` and `.dev.vars` files, so such a file cannot be committed by mistake; still, keep credentials in a password manager or your shell's environment where you can.

### 1. Write the deployment's configuration, outside the repository

Copy the example to a folder of your own, outside the checkout, and give it the deployment's values: the Worker's name, its custom domain, `OWNER_PERSON_ID` and, if you want other than 50 seconds, `RECEIVE_HOLD_LIMIT_MS`. Leave `HOST_VERSION` unset in a deployment from a checkout: the host's package, `@politburo/host-cloudflare` (#375), sets it to its own version, which the Worker tells the owner alone in `politburo-host-version`. Set by hand, it must be a release's version as npm writes it, such as `1.2.0` or `1.2.0-rc.1`, never `v1.2.0` or a commit: any other value makes every request with the owner's token a fault, `apply` and `issue-code` included, while sessions carry on. Keep its `observability` setting as the example has it: Workers Logs on, so the platform keeps the host's log, and invocation logs off, so it keeps no invocation log, the platform's own record of each call's URL and headers, which hold the workspace's name, a session's web address and the caller's address. The platform's API reference gives a stored log line a field for its request's URL, which holds the deployment's domain as well as the workspace's name, so take it that a line the host logs may carry both, and check before sharing one; a stored line settles whether the field is filled. `wrangler tail` prints each call's URL beside its lines, so the same goes for what it printed. A fault line holds no credential, but it may name the deployment's topology, its teams and its positions, so check it before sharing it publicly. A deployment's file written before 24 Dec 2026 has no such setting, or has `observability` on without `invocation_logs` off, which leaves invocation logs on, since they are on by default: set it as the example has it and deploy again.

```sh
mkdir -m 700 ~/politburo-deploy
cp packages/host-cloudflare/wrangler.deploy.example.jsonc ~/politburo-deploy/politburo.jsonc
```

The file holds a deployment's details (its name, hostnames and settings), so it never goes in this repository, which is public. It holds no secret. The part marked "kept equal to wrangler.jsonc" is the Worker itself: the compatibility date, the Durable Objects' bindings and the migrations. When a change to this repository adds a migration to `wrangler.jsonc`, add the same migration, and the binding that comes with it, to the deployment's file before deploying that change; a test keeps the example equal, but nothing can check a file outside the repository. The directory of the deployment's people came this way (26 Dec 2026): a second binding, `DIRECTORY`, to the class `DirectoryObject`, and the migration `v2` that creates it, both as the example shows. A deployment whose file lacks them works as before, and the smoke run tells its owner so on standard error, apart from the record, which is for pasting into a public pull request, but people other than the owner can be added only once it has them.

### 2. Deploy

```sh
pnpm --dir packages/host-cloudflare run deploy-worker ~/politburo-deploy/politburo.jsonc
```

This is `wrangler deploy src/index.ts --config <file>`: the script names the Worker's entry point, so the file needs no `main` and can sit anywhere. Give the file's path absolute (a `~/` path is, once the shell expands it): the script runs in the package's folder, so a relative path is read from there, not from where you typed it. Anything after the file is passed to Wrangler. Add `--dry-run` to build the Worker and list its bindings without an account or an upload. Use `pnpm run deploy-worker`, not `pnpm deploy`, which is a pnpm command of its own.

A deployment goes forward only: once a release that adds a schema step or a new version of an event has run, an earlier release cannot open what it wrote, so fix a fault after a deploy by deploying a fix, never by deploying an earlier release again. The same holds for a Durable Object's migrations: once `v2` has run, never deploy the deployment again from a file without it, since Wrangler, finding the deployed Worker's last migration missing from the file, warns and sends every migration the file has again from that one (read in Wrangler's source, not run). The design's [rule for deploying](../../docs/design/runtime-and-deployment.md#deploying-the-cloudflare-host) says why, and its Decisions table dates it (24 Dec 2026, the owners' ruling on #259).

The first deploy of a host that holds receives over hibernatable sockets (#472), over one that held them in memory, can hold up a message for about 20 seconds, once, some five minutes after the deploy, when the platform moves each object still on its older code to the new one. Nothing is lost, and listeners carry on without a restart, CLI 0.4.1 and later included. Later deploys of it over itself delay nothing that was seen.

### 3. Set the secrets

Each secret is set with `wrangler secret put`, which reads the value from its input, so the value never appears in a command line, a shell history or a file in the repository. Wrangler trims the newline that `openssl` ends its output with. Setting a secret makes a new version of the deployed Worker. A workspace already running keeps the version it has until the platform starts it again, so for a while a busy workspace may still run with the old value. After a deploy the platform waits up to about five minutes by default before it restarts an active workspace; that a secret's new version is held to the same wait is our reading, not something the platform promises, so after changing a secret to revoke tokens, check that a token issued before is refused before you rely on it.

- **`DEPLOYMENT_SECRET`**: what each workspace's credential key, and the key of every person token, is derived from. At least 32 bytes. Changing it ends every person token, as it ends every workspace's codes and session tokens. Nobody needs to read it, so generate it straight into Wrangler:

  ```sh
  openssl rand -hex 32 | pnpm --dir packages/host-cloudflare exec wrangler secret put DEPLOYMENT_SECRET --config ~/politburo-deploy/politburo.jsonc
  ```

  Changing it ends every enrolment code and session token the deployment has issued, in every workspace, which is how they are all revoked at once. A workspace already running still accepts them until the platform starts it again, as the paragraph above says. **Never set it back to an earlier value:** the codes and tokens issued under that value would check again.

- **`OWNER_TOKEN`**: the owner's credential, sent as `Authorization: Owner <token>`. At least 32 bytes, with no whitespace in it. The owner needs to keep it, so generate it into your password manager, or into a file only you can read outside the repository, and pipe it from there. A secret cannot be read back from Cloudflare, so copy a token made into a file to your password manager before setting it, and delete the file only once the smoke run below no longer needs it:

  ```sh
  (umask 077; openssl rand -hex 32 > ~/politburo-deploy/owner-token)
  pnpm --dir packages/host-cloudflare exec wrangler secret put OWNER_TOKEN --config ~/politburo-deploy/politburo.jsonc < ~/politburo-deploy/owner-token
  ```

- **`TELL_WEBHOOK_URL`**, optional: the `https://` address of a chat webhook through which a person is told of positions whose mail nobody has asked for, and of a send refused at a limit on sending. Each telling is a `POST` of JSON with one key, `{"text": "..."}`, which incoming webhooks of the common chat services take as a message: a bold first line with an emoji, a line for each position or limit, and the workspace and topology last, as `` `acme / build` `` (the topology alone where the platform runs the alarm without giving the workspace's name), in the marks those services share (`*bold*`, a backtick, `•`, `<address|words>`). The address is a credential, since anyone holding it can post to the channel, so set it as a secret, typing or pasting it when Wrangler asks:

  ```sh
  pnpm --dir packages/host-cloudflare exec wrangler secret put TELL_WEBHOOK_URL --config ~/politburo-deploy/politburo.jsonc
  ```

  Unset or empty, nobody is told, and the owner's `positions --as-person --waiting` is where such positions show. An address that is not `https://`, or a webhook that does not answer 2xx within ten seconds, refuses the telling; the host logs the refusal on a line of its own, which names only its status or its kind of error and never the address, and the telling is tried again a minute later. A webhook that does not answer holds the alarm ten seconds for each topology with a telling, so other work due runs late, but runs.

Set `DEPLOYMENT_SECRET` first. Until `OWNER_TOKEN` is set nobody is the owner, so no workspace can be created; once it is, every operation that needs a workspace's credential key would be a fault without the deployment secret. Check that both are set, by name only, with `wrangler secret list --config <file>`. The settings `OWNER_PERSON_ID` and `RECEIVE_HOLD_LIMIT_MS` are not secrets; they are in the deployment's file, under `vars`, and are set by each deploy.

### 4. Run the smoke run against it

```sh
POLITBURO_BASE_URL=https://politburo.example.org \
POLITBURO_WORKSPACE=smoke \
POLITBURO_OWNER_TOKEN="$(cat ~/politburo-deploy/owner-token)" \
pnpm --dir packages/host-cloudflare run smoke
```

It runs the minimum version end to end over HTTP (apply, two codes, two sessions report in, a receive with no mail held for the wait it asked, a send that answers a waiting receive, fetch, both acks, a second report-in and `session_replaced`), then checks that a held receive whose client disconnects records no handover, and last acks the second message, so it leaves no mail unread. It prints a record to paste into a pull request, which holds no token, code, secret or base URL, nor anything the Worker tells the owner alone, which goes to standard error, and exits non-zero at the first step that fails, naming it. A run that stops after a send and before its receipt ack leaves that message unread, so a deployment with `TELL_WEBHOOK_URL` set tells a person of it about forty minutes later, as of any position whose mail nobody asks for: the record then says so, and the telling names the run's topology. The workspace it is given is created if it does not exist and keeps the run's test data, so give it a workspace kept for smoke runs, made from where the run is run: a workspace's object is made near the request that first asks for it, so one made far away adds trips to every step and can fail the held receive's step with nothing wrong (28 Dec 2026, [#480](https://github.com/politburo/politburo/issues/480)). It needs a receive hold limit of 3 seconds or more, and a round trip to the Worker of half a second or less, which it measures: its pauses of a second must cover a request reaching its hold. The base URL is the Worker's https origin, with no path; plain http is taken only for a Worker on the same machine.

Node 22's `fetch` ignores the proxy named by `HTTPS_PROXY`. From a cloud session that reaches the internet only through such a proxy, every request fails with a connection error; run the smoke run from a machine with direct access to the Worker.

The smoke run is tested without an account: its steps in the Workers runtime through the Worker's own `fetch`, where every step passes, and the script itself with Node against Wrangler's local dev server. The local server cannot pass on a client's disconnect to the Worker, so there the run stops at the step that checks it; only a deployed Worker shows that step passing.

### 5. On a deployment kept for tests, run the release suite

Run the suite only against a deployment with no chat webhook set, and never against production.

```sh
POLITBURO_BASE_URL=https://politburo.example.org \
POLITBURO_OWNER_TOKEN="$(cat ~/politburo-deploy/owner-token)" \
pnpm --dir packages/host-cloudflare run suite
```

The release suite ([#496](https://github.com/politburo/politburo/issues/496)) checks what a team relies on, each check in a new workspace of its own named for the run, `suite-<run>-<check>`, so it can run again on the same server and no check reads another's mail. It prints each check's steps, then a summary of pass or fail for each, with no token, code or base URL, and exits 1 when any check failed and 2, before any request, when a setting is missing or malformed. Give it a deployment kept for such runs, such as a staging one: the workspaces keep the run's data, it closes one of its own and opens it again, and the people check's removal closes for good the two workspaces its person made and asks every workspace the deployment noted to apply the removal, which in each makes the deployment's owner an owner of any topology whose owners can no longer sign in, such as the people an earlier run removed. A run takes up to about two minutes, as the minute's limit waits. The checks, and what each guards:

- **The smoke run, whole,** as step 4 runs it: the minimum version end to end.
- **A session joins, listens, reads, acks and sends:** two sessions report in, the worker's waiting receive is answered by the lead's send, the worker reads the message and acks its receipt and that it is done with it, the lead's `list_sent` says so, and the worker's message to the lead arrives.
- **A removed position drains and hands over:** the lead sends it two messages and its session takes the first; an apply without it leaves the session to drain, which a receive is told in its answer; the draining session may renew its listener's token but not direct another; it hands over and is then refused with a stop; and only the message it did not take comes back to the lead, with a reason.
- **The minute's limit on sending:** thirty sends in one clock minute are stored and the next is refused `send_limit_reached`, naming `sender_per_minute` and its bound, and a send in the next minute is stored. The limit counts the server's clock minute, not the last sixty seconds, so the check reads the server's time from the `Date` header of its answers, or this machine's clock where there is none, and starts its burst between two and ten seconds into the server's minute, waiting for the next minute if it must, since a burst that crossed into the next minute would pass with nothing wrong. The refusal must name the next minute's start as the time to send again; one that names a later minute says the burst crossed anyway, and the run is made again. The send in the next minute waits for that time and asks again each second, ten times at most, while it is refused for the same minute.
- **Closing a workspace and opening it:** a listener waiting at the close is answered `workspace_closed` with a stop when its hold ends, a session's send is refused while the workspace is closed, and once it is open the session's send, with the token it had, reaches the worker.
- **A person's allowance, renewal and removal:** the owner adds a person and sets an allowance of one workspace; the person makes a workspace by applying a topology, is refused `workspace_allowance_reached` for a second and `limit_not_yours_to_raise` for a raised limit, and once the allowance is two makes the second; a renewal gives a new token and the earlier one is refused `caller_unidentified`; and after the removal the person's token is refused too.
- **Sessions on older CLIs:** a session on CLI 0.4.1, the oldest the host keeps working, one on 0.12.0 and one on the newest, which npm names at the start of the run, each installed from npm into a folder of its own, joins with an invite, is woken by the lead's send, reads the message, acks its receipt and that it is done with it (by `--finished` on 0.4.1), and sends to the lead. When npm cannot name the newest or install a version, this check fails at that step, and the suite's other checks still run.

Each check sends from a position the run made, so a send refused at the minute's limit is told to a person through the chat webhook where one is set, which is why the suite runs only where none is. Telling a person of mail nobody has asked for is left out, as it waits 15 minutes and more, which would make every run that long. Each check acks the receipt of what it was sent, so a run that passed leaves no mail for such a telling; a run that failed may leave up to 31 messages of the limit's unread.

The suite runs on every change, under `pnpm check` and CI, in the Workers runtime with the Worker's own `fetch` and no secret, by `tools/suite/suite-run.test.ts`, which also breaks one answer of the Worker's at a time and sees the check that guards it fail. The older CLIs' check runs programs, which the Workers runtime cannot, so `tools/suite/older.test.ts` runs it in Node against a Worker run on this machine, with this checkout's CLI standing in for each version, and breaks what one CLI does at a time. The script's own settings are checked with Node. As the smoke run's, Node 22's `fetch` ignores `HTTPS_PROXY`.

### The suite against the packed package

CI also runs the suite against the package a release would publish ([#500](https://github.com/politburo/politburo/issues/500)), with no account and no secret, on each Node line `engines` admits. It builds and packs the host as the publish workflow does, under a version no release uses, records the tarball's SHA-256 in the run's summary, and checks it before each run. The run installs the tarball in an empty folder with the npm the host pins, checks the package holds the files the build packs, runs [the guide's](../../docs/your-own.md) dry run with its command, serves its Worker on the loopback with the Wrangler it installed, and runs the smoke run and the suite against that server, making its own owner token. A tarball packed with a file left out is run too, and must be refused for that file. To run it by hand, after a build and a pack:

```bash
node packages/host-cloudflare/tools/packed/packed.ts <tarball>
```

It exits 0 when all passed, 1 when one failed and 2 when no tarball is given. On the local runtime the smoke run cannot pass its step 17, "No handover was recorded for the listener that went away", as Wrangler's local server does not pass a client's disconnect on to the Worker, so the run passes the smoke run when that step failed for that reason, with every step before it passed; the run stops there, so its later steps, a receive from the same cursor and the second message's acks, are not run, and only a deployed Worker shows them passing. The suite's session check makes a receive and both acks, and the suite's checks all pass there. A whole run takes about a minute and a half, most of it the minute's limit.

## The platform's daily limits

The rows a workspace's object reads and writes are the limits a growing team meets first, then its requests, and running time is far from its own. Rows ran out first for one deployment on 22 Dec 2026, before a listener wrote as little as it does now. That deployment, two workspaces of 14 sessions, wrote its allowance of 100 000 SQLite rows in nine hours and then answered every call 500 until the allowance came back the next day. The rows each kind of call writes are measured in the design, under "Deploying the Cloudflare host"; since then a listener's held receives write at most one row a minute, and the calls of sessions that are working write about five each, more for a send or an apply.

A held receive does not keep its Durable Object running: the object holds it over a hibernatable WebSocket and may sleep until a notice or the hold's limit, so it is billed only for the moments it serves a call. The project measured it on 27 Dec 2026, with one workspace and five listeners: 1.7 GB-s an hour with no mail and 2.9 with a message about every minute, where the object had been billed for every second, 460.8 GB-s an hour. Each hold costs requests and rows read instead: the same workspace made about 800 requests an hour to its object with no mail and about 1 200 with mail, up to twice as many as before, and read about 68 000 rows an hour and 108 000, up to 57% more, while it wrote about as many rows as before. Against the free plan's daily 5 million rows read, 100 000 rows written and 100 000 requests (the platform's Durable Objects pricing page, read 28 Dec 2026), a day like the hour with mail uses about 52%, 51% and 28%, so size a deployment's rows first, and its requests after, by its listeners together. The requests counted are calls to the object; the messages it sends over a held socket are counted apart and cost little. [The page for a team of your own](../../docs/your-own.md#what-you-need-and-what-it-costs) works out the sum. The limits are the platform's and change with its plans: read its pricing and limits pages for the numbers that apply to your account.

When the daily rows are spent, a call that needs a Durable Object to start is answered 500 with the error `fault`, a read as well as a write: the platform's pricing page says that once an account has written its day's rows, its Durable Objects cannot start until the limit resets at 00:00 UTC, and requests that need to start an object fail even if they do not touch storage. It does not say what an object already running does. The platform puts no mark on that failure that the host can read, so neither the host nor a client can tell this from any other fault ([#222](https://github.com/politburo/politburo/issues/222)): the CLI asks again after a pause, under the same command id where the call has one, as it does for every fault but a heartbeat's, which makes one call, and `listen` keeps asking until the deployment answers again. A call that failed may still have stored its work, as a report-in stores its command before it records the contact, but asking again under the same command id is safe, since the server answers it with what it stored. Those retries end within seconds, and an outage can last hours: `apply` without `--fresh`, `enrol`, `join`, and `issue-code` given the same `--command-id`, run again by hand send the same command id again, and the server answers with what it stored, but other commands, `send` and `apply --fresh` among them, take a new one, so running `send` again may send a second copy of a message already stored, as its fault line says. No mail moves until the deployment answers again. The Worker logs each such call as a fault, and every fault line ends with a pointer to [When every call fails](../../README.md#when-every-call-fails), which says what the person who runs the host sees, where to look and what to do. A spending limit is answered the same way and lasts until it is raised or the billing period ends, so the dashboard, not the clock, says which it is; the daily requests are answered otherwise, by the platform itself, and a refusal the platform marks as one to try again is answered 503, with a notice and not a fault line, as that section says. The log is the Worker's Workers Logs, which keep lines only when the deployment's file sets `observability` on, as `wrangler.deploy.example.jsonc` does, and for 7 days at most.
