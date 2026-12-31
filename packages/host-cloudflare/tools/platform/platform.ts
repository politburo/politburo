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
// the tarball and the highest release the registry holds below its own that
// it does not mark deprecated, each with the npm the host pins and no
// credential; deploys a new server from the tarball and a server from the
// version before, by each package's own `deploy`; runs the suite's checks on the first, and on the second its
// update check, whose update is the tarball's `deploy` over it; and deletes
// both whatever the outcome. It prints a record that names no address, no
// account and no token, and exits 0 when it passed, 1 when it failed, and 2
// when a setting is missing. As the suite's own script, Node's `fetch`
// ignores HTTPS_PROXY: run it where the platform is reached directly.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { npmDeprecated, npmInstall, npmVersions } from "../npm-install/npm-install.ts";
import { npmClis } from "../suite/clis.ts";
import { cloudflareWorkers } from "./cloudflare-api.ts";
import { deployment } from "./deployment.ts";
import { processInterrupts, runOnPlatform } from "./platform-run.ts";
import { platformSuite } from "./platform-suite.ts";
import { told } from "./settle-probe.ts";

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

const NAMES = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "POLITBURO_SUITE_RUN"] as const;
const [account, token, run] = NAMES.map((name) => process.env[name] ?? "");
const missing = NAMES.filter((name) => (process.env[name] ?? "") === "");
const [tarball, digest, ...rest] = process.argv.slice(2);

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
  const suite = platformSuite({ fetch, clis });
  const outcome = await runOnPlatform({
    tarball: resolve(tarball),
    digest,
    // With no install scripts: this process holds the token, which a dependency's script could read from it.
    install: (given) => npmInstall({ ...given, scripts: "ignored" }),
    published: (home) => npmVersions({ name: "@politburo/host-cloudflare", home }),
    deprecated: (version, home) => npmDeprecated({ name: "@politburo/host-cloudflare", version, home }),
    platform: cloudflareWorkers({ fetch, account: account ?? "", token: token ?? "" }),
    deploy: deployment(account ?? "", token ?? ""),
    suite,
    told,
    interrupts: processInterrupts,
    exit: (code) => process.exit(code),
    pause: (ms) => new Promise((done) => setTimeout(done, ms)),
    run: run ?? "",
    hidden: [account ?? "", token ?? ""],
    print,
  });
  process.exitCode = outcome === "passed" ? 0 : 1;
}
