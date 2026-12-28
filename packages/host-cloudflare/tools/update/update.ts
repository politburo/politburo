#!/usr/bin/env node
// The host's release suite's update check against the packed package
// (#501), with no account and no secret. Build and pack the package as the
// packed run's own script says, then give this the tarball:
//
//   node packages/host-cloudflare/tools/update/update.ts /tmp/package/politburo-host-cloudflare-0.1.0-local.1.tgz
//
// It asks npm, with no credential, for the version its `latest` tag names,
// installs that from the registry's public packages and the tarball from the
// path given, each with the npm the host pins, serves the first on this
// machine with the Wrangler it installed, sets up a team, unread mail and a
// listener on a CLI from npm, serves the tarball's Worker in its place on the
// same storage and address, and checks nothing was lost, no send refused and
// no listener ended. It exits 0 when it passed, 1 when it failed, and 2 when
// the tarball is not given. CI runs it beside the packed run.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { npmInstall, npmLatest } from "../npm-install/npm-install.ts";
import { npmClis } from "../suite/clis.ts";
import { runUpdate } from "./update-run.ts";

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

const [given, ...rest] = process.argv.slice(2);
if (given === undefined || rest.length > 0 || statSync(given, { throwIfNoEntry: false })?.isFile() !== true) {
  print("Update run not started: give the path of the packed tarball, a file, and nothing else.");
  process.exitCode = 2;
} else {
  const clis = npmClis();
  // At exit, so an interrupt, which ends the run at once, takes the CLIs' folders away too.
  process.once("exit", () => clis.dispose());
  const outcome = await runUpdate({
    tarball: resolve(given),
    install: (given) => npmInstall({ ...given, scripts: "run" }),
    previous: (home) => npmLatest({ name: "@politburo/host-cloudflare", home }),
    print,
    clis,
  });
  process.exitCode = outcome === "passed" ? 0 : 1;
}
