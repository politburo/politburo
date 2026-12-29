import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { unstable_startWorker } from "wrangler";
import { DEPLOYED_PAUSE_MS } from "../smoke/smoke-run.ts";
import { type CheckName, type Clis, PAUSE_MS, WAKE_BOUND_MS } from "../suite/suite-run.ts";
import { LONGEST_UPDATE_MS, PLATFORM_PAUSE_MS, PLATFORM_WAKE_BOUND_MS } from "./platform-run.ts";
import { platformSuite } from "./platform-suite.ts";

// The suite the platform run gives its servers, run against Workers on this
// machine, so a limit the run passes is seen to reach the suite's checks
// (#549): the wake bound by the hold it asks of the deployment, and the pause
// by the smoke run's held receive, which asks twice the pause.

const PACKAGE = path.join(import.meta.dirname, "..", "..");
// Values for this test alone, as the host's Vitest config has its own.
const OWNER_TOKEN = "platform-suite-test-owner-token-for-tests-only-01";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

let short: Worker | undefined;
let shortBase = "";
let long: Worker | undefined;
let longBase = "";

function started(holdLimitMs: number): Promise<Worker> {
  return unstable_startWorker({
    config: path.join(PACKAGE, "wrangler.jsonc"),
    // No .env or .dev.vars a developer keeps beside the package is read.
    envFiles: [],
    sendMetrics: false,
    bindings: {
      OWNER_TOKEN: { type: "secret_text", value: OWNER_TOKEN },
      OWNER_PERSON_ID: { type: "plain_text", value: "platform-suite-owner" },
      DEPLOYMENT_SECRET: { type: "secret_text", value: "platform-suite-test-deployment-secret-for-tests-only" },
      RECEIVE_HOLD_LIMIT_MS: { type: "plain_text", value: String(holdLimitMs) },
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
}

beforeAll(async () => {
  // The first holds past the platform's pause and a send, with five seconds to
  // spare, and short of the twelve and more the wake bound and its margin ask
  // past them; the second past both and three pauses, as a deployment's does.
  [short, long] = await Promise.all([started(11_000), started(20_000)]);
  shortBase = (await short.url).origin;
  longBase = (await long.url).origin;
}, 60_000);

afterAll(async () => {
  await Promise.all([short?.dispose(), long?.dispose()]);
});

// The checks run here run no CLI.
const NO_CLIS: Clis = {
  newest: () => Promise.reject(new Error("this test runs no CLI")),
  install: () => Promise.reject(new Error("this test runs no CLI")),
};

async function suite({
  at,
  checks,
  pauseMs = PLATFORM_PAUSE_MS,
  wakeBoundMs = PLATFORM_WAKE_BOUND_MS,
}: {
  readonly at: string;
  readonly checks: readonly CheckName[];
  readonly pauseMs?: number;
  readonly wakeBoundMs?: number;
}): Promise<{ readonly outcome: string; readonly out: string }> {
  const lines: string[] = [];
  const outcome = await platformSuite({ fetch, clis: NO_CLIS })({
    baseUrl: `${at}/`,
    ownerToken: OWNER_TOKEN,
    checks,
    pauseMs,
    wakeBoundMs,
    longestUpdateMs: LONGEST_UPDATE_MS,
    print: (line) => lines.push(line),
  });
  return { outcome, out: lines.join("\n") };
}

function failedAt(out: string): string {
  return out.match(/^Failed at step .*$/m)?.[0] ?? "";
}

describe("the platform run's suite", () => {
  test("keeps the suite's pause and every other run's wake bound at a second, and the smoke run's deployed pause", () => {
    expect(PAUSE_MS).toBe(1_000);
    expect(WAKE_BOUND_MS).toBe(1_000);
    expect(DEPLOYED_PAUSE_MS).toBe(1_000);
    expect(PLATFORM_PAUSE_MS).toBe(6_000);
    expect(PLATFORM_WAKE_BOUND_MS).toBe(5_000);
  });

  test("refuses a hold too short for the platform's wake bound, which a second's bound passes", async () => {
    const platform = await suite({ at: shortBase, checks: ["session"] });
    expect(platform.outcome).toBe("failed");
    expect(failedAt(platform.out)).toContain("A hold with nothing to answer lasts past the time the wake took");
    expect(failedAt(platform.out)).toContain("the deployment's hold limit is too short to judge the wake");
    // The same Worker with a second's bound: the refusal is the longer bound's.
    const other = await suite({ at: shortBase, checks: ["session"], pauseMs: PAUSE_MS, wakeBoundMs: WAKE_BOUND_MS });
    expect(other.outcome, other.out).toBe("passed");
  }, 90_000);

  test("passes the wake on a deployment whose hold outlasts the platform's bound", async () => {
    const { outcome, out } = await suite({ at: longBase, checks: ["session"] });
    expect(outcome, out).toBe("passed");
  }, 90_000);

  test("pauses the smoke run for the platform's pause, its first receive held for two of them", async () => {
    const { outcome, out } = await suite({ at: longBase, checks: ["smoke"] });
    // Wrangler's local server does not pass a client's disconnect on to the Worker, as smoke.test.ts says, so the
    // run fails there and nowhere before; a deployed Worker is told.
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('"No handover was recorded for the listener that went away"');
    const held = [...out.matchAll(/held (\d+) ms/g)].map((found) => Number(found[1]));
    expect(held).toHaveLength(1);
    expect(held[0]).toBeGreaterThanOrEqual(2 * PLATFORM_PAUSE_MS);
  }, 120_000);
});
