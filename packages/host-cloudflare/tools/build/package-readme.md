# @politburo/host-cloudflare

The Cloudflare host for [Politburo](https://github.com/politburo/politburo): a Worker that routes each request to its workspace, and one Durable Object per workspace with its built-in SQLite. This package holds the Worker, built, and a command that deploys it to your own Cloudflare account. You need no checkout of the repository.

## What you need

- Node 22.21 or later in the 22 line, the 24 line, or 26 or later.
- A Cloudflare account, and a credential for it that Wrangler can use: run `npx wrangler@4.173.1 login` once, or set an API token in `CLOUDFLARE_API_TOKEN`, with `CLOUDFLARE_ACCOUNT_ID` when the token reaches more than one account. That is the Wrangler the package was tested with and installs, pinned, so name the same version wherever this page runs Wrangler.

## Try it first

A dry run builds the Worker as the package holds it. It needs no account, uploads nothing and keeps nothing. Add `--show-wrangler` to see Wrangler's own account of the build, with the Worker's bindings:

```sh
npx @politburo/host-cloudflare@latest deploy --name my-team --dry-run
```

`npx @politburo/host-cloudflare@latest --help` lists every option with a line each.

The first run of a version installs about 200 megabytes, the package, Wrangler, and the build tool and local runtime Wrangler brings for your platform, and npm's cache, which keeps the downloads as well, can grow by more than twice that. On a slow line that may take minutes, and npx prints nothing while it downloads. The command's first line appears as soon as it can, once npx starts it: it says what it is building or deploying, before Wrangler is asked anything. A later run of the same version takes what npm has kept in its cache.

## Deploy

Use a dedicated HTTPS origin. Successful sign-in clears storage for that origin, including unrelated data. **Do not issue links until you verify redaction.** Before rollout, use dummy values to check that platform logs, proxies, log exports, traces and error reports omit the query, request and response bodies, Authorization, Cookie and Set-Cookie on `/sign-in/link`, `/sign-in` and `/workspaces`. The Worker cannot redact records made upstream.

```sh
npx @politburo/host-cloudflare@latest deploy --name my-team --domain politburo.example.org
```

`--name` is the Worker's name in your account. `--domain` serves it on a domain of your own, which must be a zone in the same account. Without it the Worker is served on the account's `workers.dev` address. The address is part of every session's state, so moving a deployment to another address later means every session reports in again: choose the address you mean to keep.

The command does four things, in this order:

1. It keeps the deployment's settings in `~/.config/politburo/<name>/deployment.json`, or under `$XDG_CONFIG_HOME/politburo` when that is set. The folder is yours alone (mode 700). It holds no secret. The Worker's address and an `--owner-token-file` you give are kept there only once the deploy has worked, since a later run sends the owner token to that address, read from that file.
2. It deploys the Worker.
3. It sets `DEPLOYMENT_SECRET` to 32 random bytes, which nobody needs to read and which no file keeps. Every workspace's credential key, and the key of every person token, is derived from it, so changing it ends every person token, as it ends every workspace's codes and session tokens.
4. It makes the owner token, keeps it in `owner-token` beside the settings (mode 600) and sets `OWNER_TOKEN` to it. Copy the token to your password manager: Cloudflare cannot give a secret back.

Each secret goes to Wrangler on its standard input, so it never appears in a command line, a shell history or the command's output. A secret already set is left as it is, so running the command again never changes either one.

Wrangler runs with the settings the command wrote in the deployment's folder, from an empty temporary folder named after the Worker, so a `wrangler.json` or `.env` in the folder you start it from, or in the deployment's, changes nothing. The folder is named after the Worker because Wrangler, run by a coding agent on an account with no workers.dev subdomain yet, registers one named after the folder it runs in, for the whole account. Which account it deploys to is Wrangler's to say: the account your login or `CLOUDFLARE_ACCOUNT_ID` names. The kept settings do not record it, so a later run from a login to another account deploys there, and finds no Worker of that name unless that account has one: run every deploy of one deployment as the same account.

Wrangler's own output is kept, not shown, and printed whole only for a step that fails, so a run that works says a few lines of its own and any warning Wrangler gave, such as that a deploy overrides edits made in the dashboard. Give `--show-wrangler` to see Wrangler's output as it runs.

When it finishes, it prints the Worker's address. Give that to [`@politburo/cli`](https://www.npmjs.com/package/@politburo/cli) as `POLITBURO_URL`, with the token as `POLITBURO_OWNER_TOKEN`, and apply a topology.

### The other options

- `--owner-person-id <id>`: the person the owner token stands for, `owner` unless you give another.
- `--hold-limit-ms <ms>`: how long a receive is held, from 1000 to 300000. The Worker's own default is 50 seconds.
- `--tell-webhook-file <path>`: set `TELL_WEBHOOK_URL` from this file, so a person is told in a chat channel (see below).
- `--show-wrangler`: show Wrangler's own output as it runs.
- `--owner-token-file <path>`: the file to keep the owner token in, or to take an existing one from, instead of `owner-token` beside the settings. The folder it is in must already exist. The path is kept with the settings once the Worker is deployed, so a later run uses the same file without being told. A path to a file that does not exist, whose last part is 32 characters or more with no space once spaces around it are taken off, is refused before anything is done, since it reads as the owner token pasted where the path goes: give the token's file a shorter name. A path that names a file which does not exist while `OWNER_TOKEN` is already set is not kept, so a mistyped path does not replace the one kept before.
- `--take-over`: deploy over a Worker of that name that this machine keeps nothing of, such as one deployed from a checkout. Whichever secrets it already has are kept.
- `--older`: deploy a version older than the one last deployed (see below).

## Telling a person of mail nobody asks for

The Worker can tell a person when a position's mail has waited with no session asking for it, and when a send is refused at a limit on sending, by posting to a chat webhook. Each telling is a `POST` of JSON with one key, `text`, which incoming webhooks of the common chat services take as a message. The Worker tells no one until `TELL_WEBHOOK_URL` holds the webhook's `https://` address. The address is a credential, since anyone holding it can post to the channel, so put it in a file of its own, on one line, readable by you alone, and give the file to the command:

```sh
npx @politburo/host-cloudflare@latest deploy --name my-team --tell-webhook-file ~/my-team-webhook
```

The command reads the address and checks that it is an `https:` address, saying nothing of what the file holds when it is not. It sends the address to Wrangler on standard input, as it does the other secrets, so it never appears in a command line or the command's output. It does not keep the file's path, since the address is needed once: a later run without the option leaves the secret as it is, and a later run with the option sets it again, replacing the address. Such a run deploys as every run does, so with `@latest` it also deploys the newest version, which may change the workspaces' storage in a way an earlier version cannot undo; to replace the address alone, name the version deployed, as `npx @politburo/host-cloudflare@<the version deployed> deploy --name my-team --tell-webhook-file ~/my-team-webhook` does. Without the option the command sets nothing, and its last line says how a person could be told.

A change takes effect within about five minutes, not at once, since a workspace already running keeps its settings until the platform starts it again. To stop the tellings, remove the secret with Wrangler, from a folder outside any other project, since Wrangler reads a `wrangler.json` in the folder it runs in or in any folder above it, and a `.env` in the folder it runs in, and could take another project's account from either; with a login that reaches more than one account, name the deployment's with `CLOUDFLARE_ACCOUNT_ID`:

```sh
npx wrangler@4.173.1 secret delete TELL_WEBHOOK_URL --name my-team
```

To see whether it is set, by name only, list the Worker's secrets the same way:

```sh
npx wrangler@4.173.1 secret list --name my-team
```

If the address leaked, replace it at the chat service as well: until the change takes effect, the Worker may still post to it.

## When a run stops partway

A run that fails says what it left: whether the settings are kept, the Worker is deployed and each secret is set. Run the same command again to finish. A run again deploys the Worker again, keeps each secret already set, but `TELL_WEBHOOK_URL`, which `--tell-webhook-file` sets again whenever it is given, and sets an owner token it already made and kept, never a new one.

One run at a time: a run holds `deploy.lock` in the deployment's folder from its list of the Worker's secrets to its last secret written, and a second run on the same machine stops while it is held, rather than waiting. A lock there means either that another deploy is running, as the process the lock records, or that one was cut off, since Ctrl-C or a killed run leaves the lock behind: the run says which file and which process, and when no deploy is running, remove that file and run again. A lock on one machine cannot see another, so never deploy one deployment from two machines at once: two first runs could each set a new `DEPLOYMENT_SECRET`, and the credentials issued under the first would stop checking.

## Upgrading

Before a new or existing deployment serves `/sign-in`, set `"redact_query_string": true` directly under Wrangler's `observability`. Verify this in the effective configuration even if invocation logs are off. The query contains a one-use token. Confirm with a dummy value that proxies, log exports, traces and error reports also redact it or exclude the path. Hold the upgrade until you have verified every layer.

The packaged command adds `redact_query_string: true` when missing and reports the addition. It preserves other observability settings. An existing deployment without observability keeps logging off. An explicit `false` stops the upgrade before Wrangler runs. In the saved `deployment.json`, set the option to `true` or remove it so the command can supply it.

Run the command with a later version: `npx @politburo/host-cloudflare@<version> deploy --name my-team`. The settings kept from the last run are used again, and the secrets are left as they are.

A deployment goes forward only. Once a release that adds a schema step, a new version of an event or a Durable Object migration has run, an earlier release cannot open what it wrote, or, for a migration, cannot be deployed without sending every migration again. So the command refuses a version older than the one it last deployed from this machine. When the settings kept hold the Worker's address and the owner token is to hand, it also asks the Worker which version it runs, sending the token only to that address, and refuses a version older than that. A Worker taken over with `--take-over` is not asked on its first run, since no deploy from this machine has recorded its address. Fix a fault after a deploy by deploying a fix. `--older` is there for a release you know adds none of the three.

## What it costs

A workspace with a listener keeps its Durable Object running all day, so the sessions you run are what to size your plan by. [The page for a team of your own](https://github.com/politburo/politburo/blob/main/docs/your-own.md) works the sums out, and the [host's own notes](https://github.com/politburo/politburo/tree/main/packages/host-cloudflare#the-platforms-daily-limits) say what a deployment meets when an allowance is spent.

## Licence

Apache-2.0. The Worker bundles packages of others, whose licences are in `dist/third-party-notices.txt`.
