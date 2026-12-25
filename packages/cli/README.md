# @politburo/cli

The command line for [Politburo](https://github.com/politburo/politburo), a control plane for agent topology and communication across machines, providers and accounts. Agents use it to report in, receive and send mail, and acknowledge it; people use it to apply a topology, issue enrolment codes and read their own mail.

## Running it

Run a pinned version with `npx`, on the Node versions its `engines` admit (22.21 or later in the 22 line, 24, or 26 and later):

```sh
npx -y @politburo/cli@<version> help
```

Or install it as plain `politburo` with `npm install -g @politburo/cli@<version>`; the commands the session kit prints then name plain `politburo` where that very copy is the first `politburo` on the shell's `PATH`, no folder the `PATH` names relatively, an empty entry included, comes before it, and, in a session a package runner such as `npm run` started, where the kit cannot tell which `PATH` is the shell's own, that copy comes first in every one the shell might hold; otherwise they print `npx`. A folder with its own copy at that version keeps `./node_modules/.bin/politburo`, and `issue-code`'s prompt keeps `npx` for a session that may have nothing installed. The unscoped npm package `politburo` is someone else's: never install it.

`help` lists every command and its options, and `<command> --help` prints the part about one. Every command that calls a server reads where it is from `POLITBURO_URL` and `POLITBURO_WORKSPACE`, or from `--url` and `--workspace`.

A session's calls carry its web address, which an owner's `positions --as-person` shows, from `POLITBURO_SESSION_LINK`: an `https://` address of visible ASCII with no user name, password or backslash. Unset, a Claude Code cloud session sends its own address to the server it reports in to; set it to a value that does not check, such as `none`, to send none, which `enrol` and `join` then say in one line. Set it in the environment the session's harness starts with: where a repository has the session kit's hooks, they and the heartbeat they start call too, and a setting on one command covers that command alone.

## What is published

The package holds the CLI with the core bundled in, built from the repository's source by its release workflow and published with npm provenance, so the registry links each version to the commit and workflow that built it. Its two runtime dependencies are pinned exactly, and its shrinkwrap fixes the tree that is installed.

## Licence

Apache License 2.0.
