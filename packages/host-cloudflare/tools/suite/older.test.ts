import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { cliAt } from "./clis.ts";
import { type CliRun, type Clis, runSuite } from "./suite-run.ts";

// The older-sessions check against a Worker run on this machine, in Node,
// since it runs CLIs as programs. The CLI from this checkout's source stands
// in for each version, as no test installs from npm; it still takes 0.4.1's
// `--finished`, so every step runs as it would against the published ones.
// Each break below changes what one CLI does and shows the step that guards
// it fail.

const PACKAGE = path.join(import.meta.dirname, "..", "..");
const SOURCE_CLI = path.join(PACKAGE, "..", "cli", "src", "main.ts");

// Values for this test alone, as the host's Vitest config has its own.
const OWNER_TOKEN = "older-test-owner-token-for-tests-only-0001";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

let worker: Worker | undefined;
let base = "";
const homes: string[] = [];

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: path.join(PACKAGE, "wrangler.jsonc"),
    // No .env or .dev.vars a developer keeps beside the package is read.
    envFiles: [],
    sendMetrics: false,
    bindings: {
      OWNER_TOKEN: { type: "secret_text", value: OWNER_TOKEN },
      OWNER_PERSON_ID: { type: "plain_text", value: "older-owner" },
      DEPLOYMENT_SECRET: { type: "secret_text", value: "older-test-deployment-secret-for-tests-only" },
      RECEIVE_HOLD_LIMIT_MS: { type: "plain_text", value: "5000" },
    },
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      persist: false,
      watch: false,
      remote: false,
      logLevel: "none",
    },
  });
  base = (await worker.url).origin;
}, 60_000);

afterAll(async () => {
  await worker?.dispose();
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** The source CLI for every version, each install with a home of its own, its runs changed by `broken` where it is given. */
function sourceClis(broken?: (version: string, args: readonly string[], run: CliRun) => CliRun | undefined): Clis {
  return {
    newest: async () => "9.9.9",
    install: async (version) => {
      const home = mkdtempSync(path.join(tmpdir(), "politburo-older-test-"));
      homes.push(home);
      const run = cliAt(SOURCE_CLI, home);
      return (args, options) => (broken?.(version, args, run) ?? run)(args, options);
    },
  };
}

async function older(clis: Clis): Promise<{ readonly outcome: string; readonly out: string }> {
  const lines: string[] = [];
  const outcome = await runSuite({
    fetch,
    baseUrl: `${base}/`,
    ownerToken: OWNER_TOKEN,
    print: (line) => lines.push(line),
    tellOwner: () => {},
    checks: ["older"],
    clis,
  });
  return { outcome, out: lines.join("\n") };
}

function failedAt(out: string): string {
  return out.match(/^Failed at step .*$/m)?.[0] ?? "";
}

describe("the release suite's older-sessions check", () => {
  it("passes with a session on each CLI, and prints no code, token or base URL", async () => {
    const { outcome, out } = await older(sourceClis());
    expect(outcome, out).toBe("passed");
    for (const version of ["0.4.1", "0.12.0", "9.9.9"]) {
      expect(out).toContain(`CLI ${version}'s listener is woken by the send and names the delivery`);
    }
    expect(out).toContain("by --finished");
    expect(out).not.toContain(OWNER_TOKEN);
    expect(out).not.toContain(base);
  }, 120_000);

  it("fails at its first step when npm cannot name the newest CLI", async () => {
    const { outcome, out } = await older({
      ...sourceClis(),
      newest: () => Promise.reject(new Error("npm could not name the newest CLI, exit 1: E404")),
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      'step 1, "npm names the newest CLI": npm could not name the newest CLI, exit 1: E404',
    );
  }, 60_000);

  it("fails when a CLI's ack of receipt leaves the delivery unacked", async () => {
    const { outcome, out } = await older(
      sourceClis((version, args) =>
        version === "0.12.0" && args[0] === "ack" && args.length === 2 ? async () => ({ code: 0, out: "" }) : undefined,
      ),
    );
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("CLI 0.12.0 acks the message's receipt");
    expect(failedAt(out)).toContain("expected the state receipt_acked, got handed_over");
  }, 120_000);

  it("fails when a CLI's listener names another delivery", async () => {
    const { outcome, out } = await older(
      sourceClis((version, args, run) =>
        version === "0.4.1" && args[0] === "listen"
          ? async (given, options) => {
              // It listens, so it asks and is woken, and then names a delivery of its own.
              await run(given, options);
              return { code: 0, out: "00000000-0000-4000-8000-000000000000 m 1\n" };
            }
          : undefined,
      ),
    );
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the listener's line does not name the delivery sent");
  }, 60_000);

  it("blames the server, not the CLI, when a listener the send did not wake ends late with nothing to name", async () => {
    // As a listener does whose hold ends unwoken: late, and naming nothing.
    const { outcome, out } = await older(
      sourceClis((version, args, run) =>
        version === "0.4.1" && args[0] === "listen"
          ? async (given, options) => {
              await run(given, options);
              await new Promise((resolve) => setTimeout(resolve, 1_500));
              return { code: 0, out: "" };
            }
          : undefined,
      ),
    );
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("CLI 0.4.1's listener is woken by the send and names the delivery");
    expect(failedAt(out)).toContain("the send did not wake it");
  }, 60_000);

  it("fails before the send when a CLI's listener never asks the server for mail (#514)", async () => {
    // As a listener does that starts late and so is never woken: it reads its
    // mail under the session token, which is no ask, after the send would have
    // come, and finds it waiting.
    const { outcome, out } = await older(
      sourceClis((version, args, run) =>
        version === "0.12.0" && args[0] === "listen"
          ? async (_given, options) => {
              await new Promise((resolve) => setTimeout(resolve, 3_500));
              return run(["inbox"], options);
            }
          : undefined,
      ),
    );
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("CLI 0.12.0's listener asks the server for mail");
    expect(failedAt(out)).toContain("the server had no ask for mail from the listener");
    expect(out).not.toContain("The lead sends to the session on CLI 0.12.0");
  }, 60_000);

  it("prints a failed join's output with its code and invite redacted", async () => {
    const { outcome, out } = await older(
      sourceClis((_version, args) =>
        args[0] === "join" ? async (_args, options) => ({ code: 1, out: `refused ${options.input ?? ""}` }) : undefined,
      ),
    );
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected join to exit 0, got 1: refused");
    expect(failedAt(out)).toContain("[redacted]");
    expect(out).not.toMatch(/pb1\.[A-Za-z0-9_-]{8}/);
  }, 60_000);
});
