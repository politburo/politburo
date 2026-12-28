#!/usr/bin/env node
// The release suite on the platform (#502), as the publish workflow's
// `platform-suite` job runs it, with the tarball the build job packed and
// its sha256:
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... POLITBURO_SUITE_RUN=1234-1 \
//   node packages/host-cloudflare/tools/platform/platform.ts <tarball> <sha256>
//
// The account must be one kept for this alone, holding nothing else: the
// run deletes every Worker named `politburo-release-suite-*` on it first.
// The token needs one permission, Account > Workers Scripts > Edit, and the
// account a workers.dev subdomain, where the servers are served. It installs
// the tarball and the version the registry's `latest` tag names, each with
// the npm the host pins and no credential; deploys a new server from the
// tarball and a server from the version before, by each package's own
// `deploy`; runs the suite's checks on the first, and on the second its
// update check, whose update is the tarball's `deploy` over it; and deletes
// both whatever the outcome. It prints a record that names no address, no
// account and no token, and exits 0 when it passed, 1 when it failed, and 2
// when a setting is missing. As the suite's own script, Node's `fetch`
// ignores HTTPS_PROXY: run it where the platform is reached directly.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { BUILT_COMMAND } from "../build/build.ts";
import { npmInstall, npmLatest } from "../npm-install/npm-install.ts";
import { npmClis } from "../suite/clis.ts";
import { runSuite } from "../suite/suite-run.ts";
import { cloudflareWorkers } from "./cloudflare-api.ts";
import { type Deploy, runOnPlatform, type Suite } from "./platform-run.ts";

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

const NAMES = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "POLITBURO_SUITE_RUN"] as const;
const [account, token, run] = NAMES.map((name) => process.env[name] ?? "");
const missing = NAMES.filter((name) => (process.env[name] ?? "") === "");
const [tarball, digest, ...rest] = process.argv.slice(2);

/** The longest a deploy may take; a first deploy of the host takes about a minute. */
const DEPLOY_LIMIT_MS = 10 * 60_000;

/** Runs an installed package's deploy command with its own Wrangler, as the guide's `npx` would, and keeps what it printed. */
const deploy: Deploy = ({ installed, name, config }) =>
  new Promise((done) => {
    execFile(
      process.execPath,
      [join(installed, BUILT_COMMAND), "deploy", "--name", name],
      {
        cwd: dirname(config),
        // Well inside the job's limit, so a deploy that hangs ends with time left to delete the servers.
        timeout: DEPLOY_LIMIT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          // The Node this run is on first, as in the packed run.
          PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
          HOME: dirname(config),
          XDG_CONFIG_HOME: config,
          CI: "true",
          WRANGLER_SEND_METRICS: "false",
          CLOUDFLARE_ACCOUNT_ID: account ?? "",
          CLOUDFLARE_API_TOKEN: token ?? "",
        },
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        const stopped = error?.killed === true ? `\nStopped after ${DEPLOY_LIMIT_MS / 60_000} minutes.` : "";
        done({ code, out: `${stdout}${stderr}${stopped}` });
      },
    );
  });

if (
  missing.length > 0 ||
  tarball === undefined ||
  digest === undefined ||
  rest.length > 0 ||
  statSync(tarball, { throwIfNoEntry: false })?.isFile() !== true ||
  !/^[0-9a-f]{64}$/.test(digest)
) {
  print(
    missing.length > 0
      ? `Platform run not started: set ${missing.join(", ")}.`
      : "Platform run not started: give the path of the packed tarball, a file, and its sha256, and nothing else.",
  );
  process.exitCode = 2;
} else {
  const clis = npmClis();
  // At exit, so an interrupt takes the CLIs' folders away too.
  process.once("exit", () => clis.dispose());
  const suite: Suite = async ({ baseUrl, ownerToken, checks, update, print: line }) => {
    const told: string[] = [];
    const outcome = await runSuite({
      fetch,
      baseUrl,
      ownerToken,
      print: line,
      tellOwner: (said) => told.push(said),
      checks,
      clis,
      ...(update === undefined ? {} : { update }),
    });
    // What the Worker told its owner may name the deployment, so only that it told is said; no package that passes tells.
    if (told.length > 0)
      line(
        `The Worker told its owner ${told.length} thing${told.length === 1 ? "" : "s"}, which no package that passes does.`,
      );
    return told.length === 0 ? outcome : "failed";
  };
  const outcome = await runOnPlatform({
    tarball: resolve(tarball),
    digest,
    // With no install scripts: this process holds the token, which a dependency's script could read from it.
    install: (given) => npmInstall({ ...given, scripts: "ignored" }),
    previous: (home) => npmLatest({ name: "@politburo/host-cloudflare", home }),
    platform: cloudflareWorkers({ fetch, account: account ?? "", token: token ?? "" }),
    deploy,
    suite,
    pause: (ms) => new Promise((done) => setTimeout(done, ms)),
    run: run ?? "",
    hidden: [account ?? "", token ?? ""],
    print,
  });
  process.exitCode = outcome === "passed" ? 0 : 1;
}
