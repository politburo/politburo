import { delimiter, dirname, join } from "node:path";
import { BUILT_COMMAND } from "../build/build.ts";
import { runGroup } from "./deploy-process.ts";
import { DEPLOY_LIMIT_MS, type Deploy } from "./platform-run.ts";

/**
 * Runs an installed package's deploy command with its own Wrangler, as the
 * guide's `npx` would, and keeps what it printed. Its Wrangler is a child of
 * the command, so the whole process group ends at the limit, at an interrupt
 * and once the command exits, and no upload outlives the run's deletion.
 */
export function deployment(account: string, token: string): Deploy {
  return async ({ installed, name, config, signal }) => {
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
        CLOUDFLARE_ACCOUNT_ID: account,
        CLOUDFLARE_API_TOKEN: token,
      },
      limitMs: DEPLOY_LIMIT_MS,
      signal,
    });
    return {
      code: ran.code,
      out: `${ran.out}${ran.stopped ? `\nStopped after ${DEPLOY_LIMIT_MS / 60_000} minutes.` : ""}`,
    };
  };
}
