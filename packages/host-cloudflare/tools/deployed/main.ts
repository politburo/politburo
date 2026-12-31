import { cloudflareWorkers } from "../platform/cloudflare-api.ts";
import { deployment } from "../platform/deployment.ts";
import { told } from "../platform/settle-probe.ts";
import { acrossUpdate, checks } from "./checks.ts";
import { runChecks } from "./run.ts";

const {
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: token,
  POLITBURO_SUITE_RUN: run,
  RUNNER_TEMP: root,
  EARLIER,
} = process.env;
process.exitCode = 1;
if (account && token && run && root && EARLIER !== undefined) {
  try {
    const passed = await runChecks({
      platform: cloudflareWorkers({ fetch, account, token }),
      deploy: deployment(account, token),
      told,
      run,
      root,
      from: EARLIER ? "earlier" : "fresh",
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      print: (line) => process.stdout.write(`${line}\n`),
      checks,
      acrossUpdate,
    });
    if (passed) process.exitCode = 0;
  } catch {
    // Even the cause of a fetch error can name the deployment.
    process.stderr.write("The platform run failed.\n");
  }
} else process.stderr.write("Missing platform settings.\n");
