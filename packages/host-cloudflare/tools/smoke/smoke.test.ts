import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_startWorker } from "wrangler";
import { LOCAL_PAUSE_MS } from "./smoke-run.ts";

// The smoke run's script as a person runs it: Node, as a child process, with
// its settings in the environment, against the Worker run locally by
// Wrangler's dev server on the loopback interface. No account, no network
// and no install script: Miniflare finds workerd's binary through its
// platform package. What is checked here is the script's own part: its
// settings, its exit codes, its record and Node's `fetch` over real HTTP.
// That every step passes, and that the record holds none of the codes and
// tokens the Worker gave, is shown in the Workers runtime by
// `smoke-run.test.ts`, since one step cannot pass here (see below).

const PACKAGE = join(import.meta.dirname, "..", "..");
const SCRIPT = join(PACKAGE, "tools", "smoke", "smoke.ts");

// Values for this test alone, as the host's Vitest config has its own.
const OWNER_TOKEN = "smoke-test-owner-token-for-tests-only-0001";
const DEPLOYMENT_SECRET = "smoke-test-deployment-secret-for-tests-only";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;
type Ran = { readonly code: number | null; readonly out: string };

let worker: Worker | undefined;
let base = "";

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: join(PACKAGE, "wrangler.jsonc"),
    // No .env or .dev.vars a developer keeps beside the package is read.
    envFiles: [],
    sendMetrics: false,
    bindings: {
      OWNER_TOKEN: { type: "secret_text", value: OWNER_TOKEN },
      OWNER_PERSON_ID: { type: "plain_text", value: "smoke-owner" },
      DEPLOYMENT_SECRET: { type: "secret_text", value: DEPLOYMENT_SECRET },
      // The run's first receive asks to be held for two of its pauses, 12 seconds on this machine.
      RECEIVE_HOLD_LIMIT_MS: { type: "plain_text", value: "50000" },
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
});

/** Runs the script with Node as a person would, with only the environment given. */
async function smoke(env: Readonly<Record<string, string>>): Promise<Ran> {
  const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH ?? "", ...env } });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    out += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    out += text;
  });
  const [code] = await once(child, "close");
  return { code: typeof code === "number" ? code : null, out };
}

function rows(out: string): readonly string[] {
  return out.split("\n").filter((line) => /^\| \d+ \|/.test(line));
}

function slices(secret: string): readonly string[] {
  return [secret, secret.slice(0, 12), secret.slice(-12)];
}

describe("the smoke run from Node, against Wrangler's local dev server", () => {
  // Wrangler's local server puts Miniflare's entry worker in front of the
  // Worker. Its compatibility date is before 2026-11-17, so a client going
  // away does not abort the request the Worker is given, the held receive
  // is not released, and the send serves it. A deployed Worker is reached
  // without that hop, which is why the smoke run checks it there. When a
  // Wrangler upgrade makes this step pass, this test fails: make it expect
  // every step to pass.
  it("runs every step over HTTP up to the disconnect, which the local server does not pass on", async () => {
    const ran = await smoke({
      POLITBURO_BASE_URL: `${base}/`,
      POLITBURO_WORKSPACE: "smoke",
      POLITBURO_OWNER_TOKEN: OWNER_TOKEN,
    });

    const record = rows(ran.out);
    expect(record).toHaveLength(17);
    expect(record.slice(0, 16).every((line) => line.includes("| pass |"))).toBe(true);
    // On this machine the run pauses 6 seconds, as a runner shared with the other test files stalled a round trip
    // past the half second a deployment is given (#540); the first receive is held for two pauses.
    const held = /\| 200, held (\d+) ms \|$/.exec(record[5] ?? "");
    expect(Number(held?.[1])).toBeGreaterThanOrEqual(2 * LOCAL_PAUSE_MS);
    expect(record[13]).toContain("| 401 session_replaced |");
    expect(record[16]).toMatch(
      /^\| 17 \| No handover was recorded for the listener that went away \| FAIL \| \d+ ms \| 200 \|$/,
    );
    expect(ran.out).toContain(
      'Failed at step 17, "No handover was recorded for the listener that went away": expected 409 delivery_not_handed_over, got 200.',
    );
    expect(ran.out).toMatch(
      /The workspace "smoke" now exists on this deployment and holds this run's test data \(topology smoke-[a-z0-9-]+\)\.\n$/,
    );
    expect(ran.code).toBe(1);
    expect(ran.out).not.toContain(base);
    for (const part of [...slices(OWNER_TOKEN), ...slices(DEPLOYMENT_SECRET)]) expect(ran.out).not.toContain(part);
    // Six pauses of 6 seconds, which took about 40 seconds in all.
  }, 120_000);

  it("stops at the first step that fails, says which, and exits 1", async () => {
    const wrong = "smoke-test-wrong-owner-token-for-tests-only-02";
    const ran = await smoke({ POLITBURO_BASE_URL: base, POLITBURO_WORKSPACE: "smoke", POLITBURO_OWNER_TOKEN: wrong });

    expect(rows(ran.out)).toEqual([
      expect.stringMatching(
        /^\| 1 \| The owner applies a topology: the request reaches its workspace's object \| FAIL \| \d+ ms \| 401 caller_unidentified \|$/,
      ),
    ]);
    expect(ran.out).toContain(
      'Failed at step 1, "The owner applies a topology: the request reaches its workspace\'s object": expected 200 with a result, got 401 caller_unidentified.',
    );
    // The Worker answered, though not to the owner, so the record cannot say whether the workspace exists.
    expect(ran.out).toMatch(
      /\nThe workspace "smoke" may now exist on this deployment, if the Worker took the request as the owner's\.\n$/,
    );
    expect(ran.code).toBe(1);
    for (const part of slices(wrong)) expect(ran.out).not.toContain(part);
  }, 60_000);

  it("names the network failure of a Worker it cannot reach", async () => {
    // On Linux, port 0, where nothing can listen, since a server that asks for port 0 is given a free port, and a
    // connection to it is refused. A port a server of the test's own gave up can be taken by another test's server
    // before the call (#404); elsewhere a connection to port 0 fails before it is made, with another error, so the
    // test falls back to such a port, and the race can come back there; CI, on Linux, never falls back. The Fetch
    // standard counts port 0 among its bad ports, and an undici that does too would refuse the call before
    // connecting, with no ECONNREFUSED; Node's up to 8.14.1 does not.
    let unreachable = "http://127.0.0.1:0";
    let givenUp: number | undefined;
    if (process.platform !== "linux") {
      const closed = createServer().listen(0, "127.0.0.1");
      await once(closed, "listening");
      const address = closed.address();
      if (address === null || typeof address === "string") throw new Error("The server has no port");
      closed.close();
      await once(closed, "close");
      givenUp = address.port;
      unreachable = `http://127.0.0.1:${givenUp}`;
    }
    const ran = await smoke({
      POLITBURO_BASE_URL: unreachable,
      POLITBURO_WORKSPACE: "smoke",
      POLITBURO_OWNER_TOKEN: OWNER_TOKEN,
    });

    expect(ran.out).toMatch(/\nFailed at step 1, ".*": TypeError: fetch failed \(ECONNREFUSED\)\.\n$/);
    // The cause's message names the address, as it would a deployment's host, and is left out.
    expect(ran.out).not.toContain("127.0.0.1");
    // Nor a port it gave up. Port 0 cannot be searched for in a record that holds times, so on Linux the failure
    // line pinned above, which ends at the cause's code, is what shows the port is left out.
    if (givenUp !== undefined) expect(ran.out).not.toContain(String(givenUp));
    // Nothing reached the Worker, so the record says nothing of the workspace.
    expect(ran.out).not.toContain("exist");
    expect(ran.code).toBe(1);
  }, 60_000);

  it("starts nothing without its settings, and names the missing ones", async () => {
    expect(await smoke({ POLITBURO_BASE_URL: base })).toEqual({
      code: 2,
      out: "Smoke run not started: Set POLITBURO_WORKSPACE, POLITBURO_OWNER_TOKEN.\n",
    });
  });

  // Its own timeout: it spawns the smoke run twelve times, one Node start each, which passed in about two seconds on
  // a fast machine and ran past Vitest's five with every core busy (#268).
  it("refuses a base URL that is not an https origin or a local http one, a workspace outside the id syntax and a token no header can carry", async () => {
    const owner = { POLITBURO_OWNER_TOKEN: OWNER_TOKEN };
    for (const url of [
      "ftp://example.org",
      "http://example.org",
      "http://127.example.org",
      "not a url",
      "https://example.org/politburo",
      "https://example.org/?x=1",
      "https://example.org/#x",
      "https://user:pass@example.org",
    ]) {
      expect(await smoke({ ...owner, POLITBURO_BASE_URL: url, POLITBURO_WORKSPACE: "smoke" })).toEqual({
        code: 2,
        out: "Smoke run not started: POLITBURO_BASE_URL is not the Worker's https origin (or http on this machine), with no path, query or credentials.\n",
      });
    }
    expect(await smoke({ ...owner, POLITBURO_BASE_URL: base, POLITBURO_WORKSPACE: "not/a/workspace" })).toEqual({
      code: 2,
      out: "Smoke run not started: POLITBURO_WORKSPACE is not a workspace id: 1 to 64 ASCII letters, digits, _ and -, starting with a letter or a digit.\n",
    });
    for (const token of [`${OWNER_TOKEN}\nX-Other: 1`, `${OWNER_TOKEN} x`, `${OWNER_TOKEN}\u00e9`]) {
      expect(
        await smoke({ POLITBURO_OWNER_TOKEN: token, POLITBURO_BASE_URL: base, POLITBURO_WORKSPACE: "smoke" }),
      ).toEqual({
        code: 2,
        out: "Smoke run not started: POLITBURO_OWNER_TOKEN holds a character a header cannot carry: only visible ASCII, with no spaces or line breaks.\n",
      });
    }
  }, 60_000);
});
