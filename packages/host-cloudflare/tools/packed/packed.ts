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
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { NPM_BIN, npmInstall } from "../npm-install/npm-install.ts";
import { npmClis } from "../suite/clis.ts";
import { type Install, runPacked } from "./packed-run.ts";

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** npm's own install of the tarball, with a configuration of the run's own, so no login or registry a person keeps is read. */
const install: Install = ({ tarball, folder, home }) => npmInstall({ from: tarball, folder, home, scripts: "run" });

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
