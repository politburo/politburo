import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { freePort } from "../local-server/local-server.ts";
import { LONGEST_RESTART_MS } from "../local-server/restart.ts";
import { cliAt } from "./clis.ts";
import {
  type CliRun,
  type Clis,
  namedWithinBound,
  runSuite,
  UPDATE_LISTEN_MS,
  type Update,
  updateListenMs,
  updateWaitBoundMs,
} from "./suite-run.ts";

// The update check against a Worker run on this machine, in Node, since it
// runs a CLI as a program. The update ends the server and serves this
// checkout's Worker again on the same storage and port, which stands in for
// a new package served on the storage of the version published before; the
// CLI from this checkout's source stands in for the newest. An update that
// drops a stored message on the way is seen to fail the check.

const PACKAGE = path.join(import.meta.dirname, "..", "..");
const SOURCE_CLI = path.join(PACKAGE, "..", "cli", "src", "main.ts");

// Values for this test alone, as the host's Vitest config has its own.
const OWNER_TOKEN = "update-test-owner-token-for-tests-only-0001";

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function folder(name: string): string {
  const made = mkdtempSync(path.join(tmpdir(), `politburo-update-test-${name}-`));
  folders.push(made);
  return made;
}

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

/** The checkout's Worker, served at `port` on the storage in `state`, kept when it ends. */
async function serve(port: number, state: string): Promise<Worker> {
  const worker = await unstable_startWorker({
    config: path.join(PACKAGE, "wrangler.jsonc"),
    // No .env or .dev.vars a developer keeps beside the package is read.
    envFiles: [],
    sendMetrics: false,
    bindings: {
      OWNER_TOKEN: { type: "secret_text", value: OWNER_TOKEN },
      OWNER_PERSON_ID: { type: "plain_text", value: "update-owner" },
      DEPLOYMENT_SECRET: { type: "secret_text", value: "update-test-deployment-secret-for-tests-only" },
      RECEIVE_HOLD_LIMIT_MS: { type: "plain_text", value: "5000" },
    },
    dev: {
      server: { hostname: "127.0.0.1", port },
      inspector: false,
      persist: state,
      watch: false,
      remote: false,
      logLevel: "none",
    },
  });
  await worker.ready;
  return worker;
}

/** Takes away, in every object's database under `state`, the body of each message whose text holds `holding`. */
function dropBodies(state: string, holding: string): number {
  let dropped = 0;
  const files = readdirSync(state, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".sqlite"));
  for (const file of files) {
    const database = new DatabaseSync(path.join(state, file));
    try {
      const table = database.prepare("SELECT name FROM sqlite_schema WHERE name = 'message_bodies'").get();
      if (table === undefined) continue;
      const removed = database
        .prepare("DELETE FROM message_bodies WHERE instr(CAST(body AS TEXT), ?) > 0")
        .run(holding).changes;
      dropped += Number(removed);
    } finally {
      database.close();
    }
  }
  return dropped;
}

/** The source CLI as the newest, with a home of its own, its `listen` run as `listen` gives it when one is given. */
function sourceClis(listen?: CliRun): Clis {
  return {
    newest: async () => "9.9.9",
    install: async () => {
      const run = cliAt(SOURCE_CLI, folder("home"));
      return (args, options) =>
        listen !== undefined && args[0] === "listen" ? listen(args, options) : run(args, options);
    },
  };
}

async function updateCheck(
  between?: (state: string) => void,
  update?: Update,
  listen?: CliRun,
): Promise<{ readonly outcome: string; readonly out: string }> {
  const port = await freePort();
  const state = folder("state");
  let worker = await serve(port, state);
  let running = true;
  const lines: string[] = [];
  try {
    const outcome = await runSuite({
      fetch,
      baseUrl: `http://127.0.0.1:${port}/`,
      ownerToken: OWNER_TOKEN,
      print: (line) => lines.push(line),
      tellOwner: () => {},
      checks: ["update"],
      clis: sourceClis(listen),
      update:
        update ??
        (async () => {
          await worker.dispose();
          running = false;
          between?.(state);
          worker = await serve(port, state);
          running = true;
        }),
    });
    return { outcome, out: lines.join("\n") };
  } finally {
    // Not the Worker the update ended, where it could not serve the next.
    if (running) await worker.dispose();
  }
}

function failedAt(out: string): string {
  return out.match(/^Failed at step .*$/m)?.[0] ?? "";
}

describe("the release suite's update check", () => {
  it("passes across an update that keeps the storage, and prints no code or token", async () => {
    const { outcome, out } = await updateCheck();
    expect(outcome, out).toBe("passed");
    expect(out).toContain("The server is updated by the new package, its storage kept");
    expect(out).toContain("CLI 9.9.9's listener did not end over the update");
    expect(out).toContain("The worker's unread mail is all there after the update, each body as sent");
    expect(out).not.toContain(OWNER_TOKEN);
  }, 120_000);

  it("fails before the update when the listener never asks the server for mail (#515)", async () => {
    let updated = false;
    const { outcome, out } = await updateCheck(
      undefined,
      async () => {
        updated = true;
      },
      // A listener that stalls before its first call, and ends only when the check ends it.
      (_args, { signal }) =>
        new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ code: -1, out: "" }))),
    );
    expect(outcome, out).toBe("failed");
    expect(updated).toBe(false);
    expect(failedAt(out)).toMatch(
      /"CLI 9\.9\.9's listener asks the server for mail before the update": the server had no ask for mail from the listener \d+ ms after it started/,
    );
  }, 120_000);

  it("fails when the update drops a stored message", async () => {
    let dropped = 0;
    const { outcome, out } = await updateCheck((state) => {
      dropped = dropBodies(state, "unread 1 of");
    });
    expect(dropped).toBe(1);
    expect(outcome, out).toBe("failed");
    expect(failedAt(out)).toMatch(
      /"The worker's unread mail is all there after the update, each body as sent": message 1 of 3/,
    );
  }, 120_000);

  it("fails when the update loses the storage", async () => {
    const { outcome, out } = await updateCheck((state) => {
      rmSync(state, { recursive: true, force: true });
    });
    expect(outcome, out).toBe("failed");
    // The listener may be refused while the new server starts, or once it is ready.
    expect(failedAt(out)).toMatch(/over the update|after the update/);
  }, 120_000);

  it("fails at its first step when the run cannot update its server", async () => {
    const lines: string[] = [];
    const outcome = await runSuite({
      fetch: () => Promise.reject(new Error("No request is made")),
      baseUrl: "http://127.0.0.1:9/",
      ownerToken: OWNER_TOKEN,
      print: (line) => lines.push(line),
      tellOwner: () => {},
      checks: ["update"],
      clis: sourceClis(),
    });
    expect(outcome).toBe("failed");
    expect(failedAt(lines.join("\n"))).toBe(
      'Failed at step 1, "The run serves a server it can update": this run was given no way to update its server.',
    );
  });

  it("fails when the update itself fails, with its reason", async () => {
    const { outcome, out } = await updateCheck(undefined, () =>
      Promise.reject(new Error("the new package would not serve")),
    );
    expect(outcome, out).toBe("failed");
    expect(failedAt(out)).toContain("the update failed: Error: the new package would not serve");
  }, 120_000);
});

describe("the update check's bound on a message's wait", () => {
  it("holds at 20 s past the update's length, and not one past it", () => {
    expect(namedWithinBound({ waitedMs: 20_000, updateMs: 0 })).toBe(true);
    expect(namedWithinBound({ waitedMs: 20_001, updateMs: 0 })).toBe(false);
    expect(namedWithinBound({ waitedMs: 50_000, updateMs: 30_000 })).toBe(true);
    expect(namedWithinBound({ waitedMs: 50_001, updateMs: 30_000 })).toBe(false);
  });

  it("grows with the update only as far as the CLI's longest backoff, 60 s", () => {
    expect(namedWithinBound({ waitedMs: 80_000, updateMs: 60_000 })).toBe(true);
    expect(namedWithinBound({ waitedMs: 80_001, updateMs: 60_000 })).toBe(false);
    expect(namedWithinBound({ waitedMs: 80_000, updateMs: 100_000 })).toBe(true);
    expect(namedWithinBound({ waitedMs: 80_001, updateMs: 100_000 })).toBe(false);
  });
});

describe("the update check's limit on its listener", () => {
  it("outlasts the longest update the run allows and the wait the bound then allows, with its ask before", () => {
    // The listener's first ask may take 10 s, then the update the longest the local server allows, then the wait.
    const longest = 10_000 + LONGEST_RESTART_MS + updateWaitBoundMs(LONGEST_RESTART_MS);
    expect(LONGEST_RESTART_MS).toBe(130_000);
    expect(UPDATE_LISTEN_MS).toBeGreaterThan(longest);
    // And not so far past it that a listener that never comes back holds the run for long.
    expect(UPDATE_LISTEN_MS - longest).toBeLessThanOrEqual(10_000);
  });

  it("outlasts a longer update given it, as the platform run's deploy and waits are", () => {
    const update = 30 * 60_000;
    const longest = 10_000 + update + updateWaitBoundMs(update);
    expect(updateListenMs(update)).toBeGreaterThan(longest);
    expect(updateListenMs(update) - longest).toBe(
      UPDATE_LISTEN_MS - (10_000 + LONGEST_RESTART_MS + updateWaitBoundMs(LONGEST_RESTART_MS)),
    );
  });
});

describe("the suite's choice of checks", () => {
  it("refuses to run the update check beside another, since it ends the server they share", async () => {
    await expect(
      runSuite({
        fetch: () => Promise.reject(new Error("No request is made")),
        baseUrl: "http://127.0.0.1:9/",
        ownerToken: OWNER_TOKEN,
        print: () => {},
        tellOwner: () => {},
        checks: ["smoke", "update"],
      }),
    ).rejects.toThrow("The update check runs alone: it ends the server the other checks are using.");
  });
});
