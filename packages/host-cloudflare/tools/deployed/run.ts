import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODE_UPDATE_WAIT_MS,
  DEPLOY_LIMIT_MS,
  type Deploy,
  kept,
  type Platform,
  removeServers,
  SERVER_PREFIX,
  serving,
  type Told,
} from "../platform/platform-run.ts";
import type { Server } from "./workspace.ts";

export interface Run {
  readonly platform: Platform;
  readonly deploy: Deploy;
  readonly told: Told;
  readonly pause: (ms: number) => Promise<void>;
  readonly run: string;
  readonly root: string;
  readonly from: "earlier" | "fresh";
  readonly acrossUpdate: (server: Server, update: () => Promise<void>) => Promise<boolean>;
  readonly checks: (server: Server, print: (line: string) => void) => Promise<boolean>;
  readonly print: (line: string) => void;
}

/** The same prefix and queue as the release suite. Either run can clear up after an interrupted one. */
export async function runChecks(settings: Run): Promise<boolean> {
  const { platform, run, root, pause, print, told } = settings;
  if (!/^\d+-\d+$/.test(run) || run.length > 32) return false;
  const name = `${SERVER_PREFIX}${run}-check`;
  const folder = mkdtempSync(join(tmpdir(), "host-commit-"));
  const config = join(folder, "config");
  const remove = (names: readonly string[]) => removeServers({ platform, names, pause, out: () => {} });
  let started = false;
  let passed = false;
  let stage = "remove earlier servers";
  try {
    const stale = (await platform.workers()).filter((worker) => worker.startsWith(SERVER_PREFIX));
    if (!(await remove(stale))) return false;
    const upload = async (which: "target" | "earlier"): Promise<Server> => {
      stage = `deploy ${which}`;
      print(stage);
      started = true;
      const installed = join(root, which, "packages", "host-cloudflare", "built");
      const result = await settings.deploy({ installed, config, name, signal: AbortSignal.timeout(DEPLOY_LIMIT_MS) });
      if (result.code !== 0) throw new Error("deployment failed");
      const server = kept(config, name);
      stage = `settle ${which}`;
      await serving({ server, version: which === "target" ? "0.0.2" : "0.0.1", pause, told });
      return { ...server, cli: join(root, "target", "packages", "cli", "built", "dist", "main.js") };
    };
    const server = await upload(settings.from === "earlier" ? "earlier" : "target");
    if (settings.from === "earlier") {
      stage = "write data";
      let updated = false;
      const preserved = await settings.acrossUpdate(server, async () => {
        const after = await upload("target");
        if (after.baseUrl !== server.baseUrl || after.ownerToken !== server.ownerToken)
          throw new Error("different server");
        await pause(CODE_UPDATE_WAIT_MS);
        updated = true;
        stage = "read data";
      });
      if (!updated || !preserved) throw new Error("update failed");
      print("update passed");
    }
    stage = "checks";
    passed = await settings.checks(server, print);
  } catch {
    print(`Failed to ${stage}.`);
  } finally {
    try {
      if (started && !(await remove([name]))) {
        print("Could not confirm deletion.");
        passed = false;
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  return passed;
}
