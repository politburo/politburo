import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODE_UPDATE_WAIT_MS,
  DEPLOY_LIMIT_MS,
  type Deploy,
  kept,
  type Platform,
  processInterrupts,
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
  const stopping = new AbortController();
  const { signal } = stopping;
  let interrupted: number | undefined;
  let uploading: ReturnType<Deploy> | undefined;
  // Let the CLIs save their cursors or reach their one-second kill timer.
  // A stuck check must not hold up deletion. The final timer keeps Node
  // alive for cleanup, inside the runner's initial interrupt window.
  const cancelled = new Promise<boolean>((resolve) => {
    signal.addEventListener("abort", () => setTimeout(() => resolve(false), 2000), { once: true });
  });
  const stopListening = processInterrupts(async (code) => {
    if (interrupted !== undefined) return;
    interrupted = code;
    setTimeout(() => {
      try {
        rmSync(folder, { recursive: true, force: true });
      } finally {
        process.exit(code);
      }
    }, 6500);
    stopping.abort();
  });
  let passed = false;
  let stage = "remove earlier servers";
  const attempt = async (): Promise<boolean> => {
    const stale = (await platform.workers()).filter((worker) => worker.startsWith(SERVER_PREFIX));
    if (!(await remove(stale))) return false;
    const upload = async (which: "target" | "earlier"): Promise<Server> => {
      signal.throwIfAborted();
      stage = `deploy ${which}`;
      print(stage);
      started = true;
      const installed = join(root, which, "packages", "host-cloudflare", "built");
      uploading = settings.deploy({
        installed,
        config,
        name,
        signal: AbortSignal.any([signal, AbortSignal.timeout(DEPLOY_LIMIT_MS)]),
      });
      const result = await uploading;
      signal.throwIfAborted();
      if (result.code !== 0) throw new Error("deployment failed");
      const server = kept(config, name);
      stage = `settle ${which}`;
      await serving({ server, version: which === "target" ? "0.0.2" : "0.0.1", pause, told });
      signal.throwIfAborted();
      return {
        ...server,
        folder,
        stopping: signal,
        cli: join(root, "target", "packages", "cli", "built", "dist", "main.js"),
      };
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
    signal.throwIfAborted();
    return settings.checks(server, print);
  };
  try {
    passed = await Promise.race([attempt(), cancelled]);
  } catch {
    print(`Failed to ${stage}.`);
  } finally {
    try {
      // The deploy ends its whole process group on abort. Wait for
      // closing pipes too, so an upload cannot follow the delete.
      if (uploading !== undefined) await Promise.allSettled([uploading]);
      if (started && !(await remove([name]))) {
        print("Could not confirm deletion.");
        passed = false;
      }
    } finally {
      try {
        rmSync(folder, { recursive: true, force: true });
      } finally {
        stopListening();
        if (interrupted !== undefined) process.exit(interrupted);
      }
    }
  }
  return passed;
}
