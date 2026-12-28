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
import { statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { BUILT_COMMAND } from "../build/build.ts";
import { npmInstall, npmLatest } from "../npm-install/npm-install.ts";
import { npmClis } from "../suite/clis.ts";
import { runSuite } from "../suite/suite-run.ts";
import { cloudflareWorkers } from "./cloudflare-api.ts";
import { runGroup } from "./deploy-process.ts";
import { DEPLOY_LIMIT_MS, type Deploy, type Interrupts, runOnPlatform, type Suite, type Told } from "./platform-run.ts";

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

const NAMES = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "POLITBURO_SUITE_RUN"] as const;
const [account, token, run] = NAMES.map((name) => process.env[name] ?? "");
const missing = NAMES.filter((name) => (process.env[name] ?? "") === "");
const [tarball, digest, ...rest] = process.argv.slice(2);

/**
 * Runs an installed package's deploy command with its own Wrangler, as the
 * guide's `npx` would, and keeps what it printed. Its Wrangler is a child of
 * the command, so the whole process group ends at the limit, at an interrupt
 * and once the command exits, and no upload outlives the run's deletion.
 */
const deploy: Deploy = async ({ installed, name, config, signal }) => {
  const ran = await runGroup({
    command: process.execPath,
    args: [join(installed, BUILT_COMMAND), "deploy", "--name", name],
    cwd: dirname(config),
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
    limitMs: DEPLOY_LIMIT_MS,
    signal,
  });
  return {
    code: ran.code,
    out: `${ran.out}${ran.stopped ? `\nStopped after ${DEPLOY_LIMIT_MS / 60_000} minutes.` : ""}`,
  };
};

/** SIGINT and SIGTERM, each once, as 130 and 143. */
const interrupts: Interrupts = (handle) => {
  // The handler ends the process itself; a fault in it is a bug, which the rejection crashes on.
  const on = (signal: NodeJS.Signals): void => {
    handle(signal === "SIGINT" ? 130 : 143).catch((error: unknown) => {
      throw error;
    });
  };
  process.once("SIGINT", on);
  process.once("SIGTERM", on);
  return () => {
    process.off("SIGINT", on);
    process.off("SIGTERM", on);
  };
};

/** The version the server tells its owner at its root, as the host's own deploy reads it; nothing while it does not answer so. */
const told: Told = async ({ baseUrl, ownerToken, limitMs }) => {
  const answer = await fetch(`${baseUrl}/`, {
    headers: { authorization: `Owner ${ownerToken}` },
    signal: AbortSignal.timeout(limitMs),
  }).catch(() => undefined);
  // A new address may not resolve or answer yet, which the run asks again about.
  if (answer === undefined) return undefined;
  await answer.body?.cancel();
  return answer.headers.get("politburo-host-version") ?? undefined;
};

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
  const suite: Suite = async ({ baseUrl, ownerToken, checks, update, longestUpdateMs, print: line }) => {
    const tellings: string[] = [];
    const outcome = await runSuite({
      fetch,
      baseUrl,
      ownerToken,
      print: line,
      tellOwner: (said) => tellings.push(said),
      checks,
      clis,
      longestUpdateMs,
      ...(update === undefined ? {} : { update }),
    });
    // What the Worker told its owner may name the deployment, so only that it told is said; no package that passes tells.
    if (tellings.length > 0)
      line(
        `The Worker told its owner ${tellings.length} thing${tellings.length === 1 ? "" : "s"}, which no package that passes does.`,
      );
    return tellings.length === 0 ? outcome : "failed";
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
    told,
    interrupts,
    exit: (code) => process.exit(code),
    pause: (ms) => new Promise((done) => setTimeout(done, ms)),
    run: run ?? "",
    hidden: [account ?? "", token ?? ""],
    print,
  });
  process.exitCode = outcome === "passed" ? 0 : 1;
}
