#!/usr/bin/env node
// The host's release suite against the packed package (#500), with no
// account and no secret. Build and pack the package as the publish workflow
// does, then give this the tarball:
//
//   node packages/host-cloudflare/tools/build/build.ts --version 0.1.0-local.1 --out /tmp/host
//   mkdir -p /tmp/package
//   (cd /tmp/host && npm pack --ignore-scripts --pack-destination /tmp/package)
//   node packages/host-cloudflare/tools/packed/packed.ts /tmp/package/politburo-host-cloudflare-0.1.0-local.1.tgz
//
// It prints the tarball's SHA-256, installs it from the npm registry's
// public packages in an empty folder with the npm the host pins, checks it
// holds the files the build packs, runs docs/your-own.md's dry run with its
// command, serves its Worker on this machine with the Wrangler it installed,
// and runs the smoke run and the suite against that server, the older
// sessions' check with CLIs it installs from npm. It exits 0 when
// all passed, 1 when one failed, and 2 when the tarball is not given. CI runs
// it on each Node line `engines` admits.
import { execFile } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { npmClis } from "../suite/clis.ts";
import { type Install, runPacked } from "./packed-run.ts";

const run = promisify(execFile);
const NPM_BIN = join(import.meta.dirname, "..", "..", "node_modules", "npm", "bin");

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** npm's own install of the tarball, with a configuration of the run's own, so no login or registry a person keeps is read. */
const install: Install = async ({ tarball, folder, home }) => {
  const user = join(home, "npmrc");
  const global = join(home, "npmrc-global");
  writeFileSync(user, "");
  writeFileSync(global, "");
  await run(process.execPath, [join(NPM_BIN, "npm-cli.js"), "install", "--no-audit", "--no-fund", tarball], {
    cwd: folder,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      npm_config_userconfig: user,
      npm_config_globalconfig: global,
      npm_config_cache: join(home, "npm-cache"),
      npm_config_update_notifier: "false",
      // A run behind a proxy reaches the registry through it, as a person's npx does.
      ...Object.fromEntries(
        ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS"].flatMap((name) => {
          const value = process.env[name];
          return value === undefined ? [] : [[name, value]];
        }),
      ),
    },
  });
};

const [given, ...rest] = process.argv.slice(2);
if (given === undefined || rest.length > 0 || statSync(given, { throwIfNoEntry: false })?.isFile() !== true) {
  print("Packed run not started: give the path of the packed tarball, a file, and nothing else.");
  process.exitCode = 2;
} else {
  // The older sessions' check installs published CLIs from npm, as the suite's own script does.
  const clis = npmClis();
  // At exit, so an interrupt, which ends the run at once, takes the CLIs' folders away too.
  process.once("exit", () => clis.dispose());
  const outcome = await runPacked({ tarball: resolve(given), install, npx: join(NPM_BIN, "npx-cli.js"), print, clis });
  process.exitCode = outcome === "passed" ? 0 : 1;
}
