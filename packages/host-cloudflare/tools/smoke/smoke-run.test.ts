import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { instant, noProviders, runDue, type Telling } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { DIRECTORY_HEADER, DIRECTORY_MISSING } from "../../src/directory-told/directory-told.ts";
import { ObjectWake } from "../../src/object-wake/object-wake.ts";
import { worker } from "../../src/worker/worker.ts";
import { DIRECTORY_HEADER_READ, DIRECTORY_MISSING_NOTE, runSmoke, type SmokeFetch } from "./smoke-run.ts";

// The smoke run's steps in the Workers runtime, against a real Durable Object:
// its `fetch` is the Worker's own default export, so a request and its
// signal reach the Worker as the platform hands them over, with no local
// server in between. Here every step passes, the disconnect included, which
// Wrangler's local dev server cannot show (see `smoke.test.ts`). The answers
// are kept, so the test can look for each code and token the Worker gave the
// run in the record the run printed. A Worker that answers wrongly is made by
// changing one answer on its way back, which shows that the run checks every
// answer it reads.

const ORIGIN = "https://politburo.invalid";
/**
 * The pause for the runs other than the first, shorter than the deployed
 * run's 1 second. Step 6 reads a round trip the test sets (see `setClock`),
 * but the later steps still rely on a pause covering a request reaching its
 * hold, which 200 ms left a loaded runner too little of (issue #170). It must
 * also fit the tests' hold limit of 3 seconds: the first receive asks to be
 * held for twice the pause, and a listener's hold must outlast a pause and a
 * round trip.
 */
const QUICK_PAUSE_MS = 750;

function setting(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER_TOKEN = setting(env.OWNER_TOKEN, "OWNER_TOKEN");
const DEPLOYMENT_SECRET = setting(env.DEPLOYMENT_SECRET, "DEPLOYMENT_SECRET");

type Body = Readonly<Record<string, unknown>>;

/** What a changed Worker does to the answer to the request at `index`, counted from 0 in the order the run sends them. */
type Change =
  /** Answers the request itself, 500 `fault`, without passing it to the Worker. */
  | { readonly kind: "fault"; readonly index: number }
  /** Passes the request to the Worker and changes the answer's JSON body, keeping its status. */
  | { readonly kind: "rewrite"; readonly index: number; readonly body: (body: Body) => unknown }
  /** Passes a receive to the Worker with no wait, so it is answered at once, empty, whatever wait it asked. */
  | { readonly kind: "unheld"; readonly index: number }
  /**
   * Passes the request to the Worker without the client's signal, as
   * Wrangler's local dev server does, so the Worker's hold outlives the
   * client: the run's request still ends at its abort, and the Worker's goes
   * on unseen. The Worker is given the request only at the abort, so its hold
   * of the tests' 3-second limit starts one pause before the second send, not
   * two, and the run's next request, that send, throws if the hold has ended
   * all the same, so a runner too slow for it says so instead of passing.
   */
  | { readonly kind: "no_disconnect"; readonly index: number };

/**
 * The run's clock in every test: the real one, except that step 6 reads the
 * round trip the test set, so no test of the run hangs on the runner's speed.
 * The measured receive is the run's first receive. Once it is answered, the
 * clock reads its start plus the wait it asked plus `roundTrip` until the
 * run's next request, then runs on from there, so every other time the run
 * reads stays real: a receive answered before its wait, or a listener
 * answered before the send, still fails as it would.
 */
type SetClock = { readonly now: () => number; readonly fetch: (inner: SmokeFetch) => SmokeFetch };

function setClock(roundTrip: number): SetClock {
  let offset = 0;
  let held: number | undefined;
  let measured = false;
  // The time the clock last gave the run: for the measured receive, the run's own start of it.
  let last = 0;
  const real = (): number => performance.now() + offset;
  return {
    now: () => {
      last = held ?? real();
      return last;
    },
    fetch: (inner) => async (url, init) => {
      if (held !== undefined) {
        offset += held - real();
        held = undefined;
      }
      if (measured || !url.endsWith("/v1/receive")) return inner(url, init);
      measured = true;
      const sent: unknown = JSON.parse(String(init.body));
      const wait = typeof sent === "object" && sent !== null ? Reflect.get(sent, "wait") : undefined;
      if (typeof wait !== "number") throw new Error("The run's first receive does not ask to wait");
      const started = last;
      const response = await inner(url, init);
      // A receive answered before its wait is left as it came, for the run's own check of the hold.
      if (real() - started >= wait) held = started + wait + roundTrip;
      return response;
    },
  };
}

/**
 * Which deployment the run meets: the test configuration's, or one whose own
 * configuration lacks the directory's class (#420), which is the Worker given
 * an `env` with no `DIRECTORY` binding.
 */
type Deployment = "configured" | "no_directory";

const { DIRECTORY: _directory, ...withoutDirectory } = env;

function fetchFrom(deployment: Deployment, request: Request): Promise<Response> {
  switch (deployment) {
    case "configured":
      return exports.default.fetch(request);
    case "no_directory":
      return calledDirectly(request);
    default:
      return unreachableDeployment(deployment);
  }
}

/**
 * The Worker called as a function, as `exports.default.fetch` calls it but
 * with an `env` of the test's own. A client's fetch ends at its abort, while
 * a call to the function would wait for the Worker's answer, which the
 * Worker gives once the object's call is cut off: the call ends at the abort
 * here too, so the disconnect is the client's going away, as over the
 * platform's own fetch.
 */
function calledDirectly(request: Request): Promise<Response> {
  const signal = request.signal;
  return new Promise((resolve, reject) => {
    const away = (): void => reject(new DOMException("The client went away", "AbortError"));
    if (signal.aborted) return away();
    signal.addEventListener("abort", away, { once: true });
    worker.fetch(request, withoutDirectory).then(resolve, reject);
  });
}

function unreachableDeployment(deployment: never): never {
  throw new Error(`No such deployment: ${String(deployment)}`);
}

/** The run's `fetch`: the Worker's default export, keeping each answer's text, with one answer changed if asked. */
function through(answers: string[], change: Change | undefined, deployment: Deployment): SmokeFetch {
  let count = 0;
  const hold = { open: false };
  return async (url, init) => {
    const index = count;
    count += 1;
    if (change?.kind === "no_disconnect" && change.index + 1 === index && !hold.open) {
      throw new Error("The hold that outlived its client ended before the second send, so step 17 shows nothing");
    }
    if (change?.kind === "fault" && change.index === index) {
      return Response.json({ error: { code: "fault" } }, { status: 500 });
    }
    if (change?.kind === "no_disconnect" && change.index === index) return withoutDisconnect(url, init, hold);
    const sent = change?.kind === "unheld" && change.index === index ? unheld(init) : init;
    const response = await fetchFrom(deployment, new Request(url, sent));
    const text = await response.text();
    answers.push(text);
    if (change?.kind === "rewrite" && change.index === index) {
      return Response.json(change.body(JSON.parse(text)), { status: response.status });
    }
    return new Response(text, { status: response.status, headers: response.headers });
  };
}

function withoutDisconnect(url: string, init: RequestInit, hold: { open: boolean }): Promise<Response> {
  const { signal, ...rest } = init;
  if (signal === undefined || signal === null) throw new Error("The request to hold has no signal to outlive");
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(new DOMException("The client went away", "AbortError"));
      hold.open = true;
      const ended = (): void => {
        hold.open = false;
      };
      exports.default.fetch(new Request(url, rest)).then(ended, ended);
    });
  });
}

function unheld(init: RequestInit): RequestInit {
  const body: unknown = JSON.parse(String(init.body));
  if (typeof body !== "object" || body === null) throw new Error("A receive's body is an object");
  return { ...init, body: JSON.stringify({ ...body, wait: 0 }) };
}

/** Every string under a key named `code`, `token` or `text` in the answers: the codes and tokens the Worker gave. */
function credentialsIn(texts: readonly string[]): readonly string[] {
  const found: string[] = [];
  const walk = (value: unknown, key: string): void => {
    if (typeof value === "string") {
      if (["code", "token", "text"].includes(key)) found.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
    } else if (typeof value === "object" && value !== null) {
      for (const [name, inner] of Object.entries(value)) walk(inner, name);
    }
  };
  for (const text of texts) walk(JSON.parse(text), "");
  return found;
}

function slices(secret: string): readonly string[] {
  return [secret, secret.slice(0, 12), secret.slice(-12)];
}

type Ran = {
  readonly outcome: string;
  readonly out: string;
  readonly told: readonly string[];
  /** Both streams in the order they were written, as a terminal shows them. */
  readonly shown: readonly string[];
  readonly answers: readonly string[];
};

async function smoke(
  workspace: string,
  options: {
    readonly change?: Change;
    readonly pauseMs?: number;
    readonly clock?: SetClock;
    readonly deployment?: Deployment;
  } = {},
): Promise<Ran> {
  const answers: string[] = [];
  const lines: string[] = [];
  const told: string[] = [];
  const shown: string[] = [];
  const clock = options.clock ?? setClock(0);
  const outcome = await runSmoke({
    fetch: clock.fetch(through(answers, options.change, options.deployment ?? "configured")),
    now: clock.now,
    baseUrl: `${ORIGIN}/`,
    workspace,
    ownerToken: OWNER_TOKEN,
    print: (line) => {
      lines.push(line);
      shown.push(line);
    },
    tellOwner: (line) => {
      told.push(line);
      shown.push(line);
    },
    ...(options.pauseMs === undefined ? {} : { pauseMs: options.pauseMs }),
  });
  return { outcome, out: lines.join("\n"), told, shown, answers };
}

function rows(out: string): readonly string[] {
  return out.split("\n").filter((line) => /^\| \d+ \|/.test(line));
}

function resultField(body: Body, key: string): unknown {
  const result = body.result;
  return typeof result === "object" && result !== null ? Reflect.get(result, key) : undefined;
}

function withResult(body: Body, fields: Body): unknown {
  const result = body.result;
  return { result: { ...(typeof result === "object" && result !== null ? result : {}), ...fields } };
}

// Each keeps the answer's status and changes what its step checks in the body.
const REWRITES: readonly {
  readonly name: string;
  readonly index: number;
  readonly step: number;
  readonly body: (body: Body) => unknown;
}[] = [
  { name: "a topology without its positions", index: 0, step: 1, body: (body) => withResult(body, { positions: [] }) },
  { name: "a session of another generation", index: 2, step: 3, body: (body) => withResult(body, { generation: 2 }) },
  {
    name: "a receive with no mail that returns a notice",
    index: 5,
    step: 6,
    body: (body) => withResult(body, { notices: [{ delivery: "d", message: "m", cursor: 1 }] }),
  },
  { name: "a waiting receive with no notice", index: 6, step: 8, body: (body) => withResult(body, { notices: [] }) },
  { name: "a send with no delivery", index: 7, step: 7, body: (body) => withResult(body, { deliveries: [] }) },
  { name: "a fetch of another body", index: 8, step: 9, body: (body) => withResult(body, { body: "another body" }) },
  {
    name: "a fetch from another session",
    index: 8,
    step: 9,
    body: (body) => withResult(body, { sender: { ...Object(resultField(body, "sender")), generation: 2 } }),
  },
  {
    name: "a replaced session's refusal without stop",
    index: 13,
    step: 14,
    body: () => ({ error: { code: "session_replaced" } }),
  },
  {
    name: "a receive that returns the second message twice",
    index: 17,
    step: 18,
    body: (body) => {
      const notices = resultField(body, "notices");
      return withResult(body, { notices: Array.isArray(notices) ? [...notices, ...notices] : notices });
    },
  },
];

describe("the smoke run's steps, through the Worker in the Workers runtime", () => {
  it("passes every step, and its record holds no code, token or secret", async () => {
    const { outcome, out, answers } = await smoke("smoke-run");

    expect(out).toContain("All 20 steps passed.");
    expect(outcome).toBe("passed");
    const record = rows(out);
    expect(record).toHaveLength(20);
    expect(record.filter((line) => !line.includes("| pass |"))).toEqual([]);
    expect(record[5]).toMatch(/\| 200, held \d+ ms \|$/);
    expect(record[7]).toMatch(/\| 200, answered after \d+ ms \|$/);
    expect(record[14]).toContain("| disconnected |");
    expect(record[16]).toContain("| 409 delivery_not_handed_over |");
    expect(record.slice(-2).map((line) => line.split(" | ")[1])).toEqual([
      "The worker acks the second message's receipt",
      "The worker acks the second message's processing",
    ]);
    expect(out).toContain("The worker acked both messages as done, so the run leaves no mail unread");
    expect(out).not.toContain("may, a while from now, tell a person");
    expect(out).toMatch(/The workspace "smoke-run" now exists on this deployment and holds this run's test data/);
    expect(out).not.toContain(ORIGIN);

    // The search finds what it looks for: three codes, and from each of three report-ins a session token and a mailbox token.
    const credentials = credentialsIn(answers).filter((value) => value.length >= 32);
    expect(credentials.length).toBeGreaterThanOrEqual(9);
    for (const secret of [OWNER_TOKEN, DEPLOYMENT_SECRET, ...credentials]) {
      for (const part of slices(secret)) expect(out).not.toContain(part);
    }
  }, 30_000);

  it("passes every step on a deployment with no directory, and tells its owner apart from the record what to add", async () => {
    const { outcome, out, told, shown } = await smoke("smoke-no-directory", {
      pauseMs: QUICK_PAUSE_MS,
      deployment: "no_directory",
    });

    expect(outcome).toBe("passed");
    expect(out).toContain("All 20 steps passed.");
    expect(told).toEqual([DIRECTORY_MISSING_NOTE]);
    // After the record's last line, so a person selecting the record on a terminal leaves it out.
    expect(shown.at(-1)).toBe(DIRECTORY_MISSING_NOTE);
    // The record is pasted into a public pull request, and the header is the owner's alone.
    expect(out).not.toContain("DIRECTORY");
    expect(DIRECTORY_MISSING_NOTE).toContain('{ "name": "DIRECTORY", "class_name": "DirectoryObject" }');
    expect(DIRECTORY_MISSING_NOTE).toContain('{ "tag": "v2", "new_sqlite_classes": ["DirectoryObject"] }');
  }, 30_000);

  it("says nothing of the directory on a deployment that has it", async () => {
    const { out, told } = await smoke("smoke-directory-held", { pauseMs: QUICK_PAUSE_MS });

    expect(told).toEqual([]);
    expect(out).not.toContain("DIRECTORY");
  }, 30_000);

  it("says the directory is missing when a run stops early, since nothing else shows it", async () => {
    const { outcome, out, told, shown } = await smoke("smoke-no-directory-stops", {
      pauseMs: QUICK_PAUSE_MS,
      deployment: "no_directory",
      change: { kind: "fault", index: 1 },
    });

    expect(outcome).toBe("failed");
    expect(told).toEqual([DIRECTORY_MISSING_NOTE]);
    expect(shown.at(-1)).toBe(DIRECTORY_MISSING_NOTE);
    expect(out).not.toContain("DIRECTORY");
  }, 30_000);

  it("reads the header the Worker names", () => {
    // The run keeps its own copy, since it runs in Node as well, where the Worker's source is not loaded.
    expect([DIRECTORY_HEADER_READ, "missing"]).toEqual([DIRECTORY_HEADER, DIRECTORY_MISSING]);
  });

  it("runs again in the same workspace, under a new topology and new command ids", async () => {
    await smoke("smoke-again", { pauseMs: QUICK_PAUSE_MS });
    const { outcome, out } = await smoke("smoke-again", { pauseMs: QUICK_PAUSE_MS });

    expect(out).toContain("All 20 steps passed.");
    expect(outcome).toBe("passed");
  }, 30_000);

  it("passes step 6 with a round trip of half the pause", async () => {
    const { outcome, out } = await smoke("smoke-bound", {
      pauseMs: QUICK_PAUSE_MS,
      clock: setClock(QUICK_PAUSE_MS / 2),
    });

    expect(rows(out)[5]).toMatch(/\| pass \| .*\| 200, held 1875 ms \|$/);
    expect(outcome).toBe("passed");
  }, 30_000);

  it("fails at step 6 with a round trip one past half the pause", async () => {
    const { outcome, out } = await smoke("smoke-past-bound", {
      pauseMs: QUICK_PAUSE_MS,
      clock: setClock(QUICK_PAUSE_MS / 2 + 1),
    });

    expect(outcome).toBe("failed");
    expect(out).toContain(
      `Failed at step 6, "A receive with no mail is held for the wait it asked, then answered empty": the round trip, ${QUICK_PAUSE_MS / 2 + 1} ms, is more than half the run's pause of ${QUICK_PAUSE_MS} ms.`,
    );
  }, 30_000);

  it("fails at step 6 when the receive is answered before its wait", async () => {
    const { outcome, out } = await smoke("smoke-unheld", {
      pauseMs: QUICK_PAUSE_MS,
      change: { kind: "unheld", index: 5 },
    });

    expect(outcome).toBe("failed");
    expect(out).toMatch(
      new RegExp(
        `Failed at step 6, "A receive with no mail is held for the wait it asked, then answered empty": answered after \\d+ ms, before the ${2 * QUICK_PAUSE_MS} ms it asked to wait\\.`,
      ),
    );
  }, 30_000);

  it("fails, naming a step, when any one answer is a fault", async () => {
    const whole = await smoke("smoke-count", { pauseMs: QUICK_PAUSE_MS });
    expect(whole.outcome).toBe("passed");
    // The disconnected receive has no answer, so the run sends one request more than it keeps answers.
    const requests = whole.answers.length + 1;
    expect(requests).toBe(20);

    const runs = await Promise.all(
      Array.from({ length: requests }, (_, index) =>
        smoke(`smoke-fault-${index}`, { change: { kind: "fault", index }, pauseMs: QUICK_PAUSE_MS }),
      ),
    );
    for (const [index, ran] of runs.entries()) {
      expect([index, ran.outcome]).toEqual([index, "failed"]);
      expect(ran.out).toMatch(/\nFailed at step \d+, ".+": .+\./);
      expect(rows(ran.out).at(-1)).toContain("| FAIL |");
      // From the first send until its receipt is acked, and from the second send until its own, mail may be left unread.
      const left = (index >= 6 && index <= 9) || (index >= 15 && index <= 18);
      expect([index, ran.out.includes("may, a while from now, tell a person")]).toEqual([index, left]);
    }
  }, 60_000);

  it("fails at step 17 when the hold outlives its client, and warns of no telling, since the receipt ack it expected to be refused was accepted", async () => {
    const { outcome, out } = await smoke("smoke-no-disconnect", {
      pauseMs: QUICK_PAUSE_MS,
      change: { kind: "no_disconnect", index: 14 },
    });

    expect(outcome).toBe("failed");
    expect(rows(out).at(-1)).toMatch(/^\| 17 \| .+ \| FAIL \| \d+ ms \| 200 \|$/);
    expect(out).toContain("expected 409 delivery_not_handed_over, got 200");
    expect(out).not.toContain("may, a while from now, tell a person");
  }, 30_000);

  it("leaves no mail unread, so the due work after it records no lapse and tells no one", async () => {
    const { outcome } = await smoke("smoke-acks", { pauseMs: QUICK_PAUSE_MS });
    expect(outcome).toBe("passed");

    const stub = env.WORKSPACE.getByName("smoke-acks");
    const after = await runInDurableObject(stub, async (instance, state) => {
      const open = await instance.storage.transaction((tx) =>
        tx.query("SELECT delivery_id, state FROM inbox WHERE state <> 'done'", []),
      );
      const marks = await instance.storage.transaction((tx) => tx.query("SELECT kind FROM due ORDER BY kind", []));
      // A day on, every mark the run left is past its time, as the alarm would meet it.
      const later = instant(Date.now() + 86_400_000);
      if (!later.ok) throw new Error("The clock gave no instant");
      const told: Telling[] = [];
      const passed: unknown[] = [];
      await runDue(
        {
          storage: instance.storage,
          wake: new ObjectWake(state.storage),
          notify: instance.holds,
          tellPeople: { tell: async (telling) => void told.push(telling) },
          providers: noProviders,
        },
        { context: { now: later.value, newId: () => crypto.randomUUID() }, passedOver: (mark) => passed.push(mark) },
      );
      const left = await instance.storage.transaction((tx) => tx.query("SELECT kind FROM due", []));
      const lapses = await instance.storage.transaction((tx) =>
        tx.query("SELECT sequence FROM events WHERE type = 'PositionAskLapsed'", []),
      );
      return { open, marks, told, passed, left, lapses };
    });

    expect(after.open).toEqual([]);
    // The proof is not empty: the run's sends left their marks for the alarm, which find nothing unread.
    expect(after.marks.length).toBeGreaterThan(0);
    expect(after.left).toEqual([]);
    expect(after.lapses).toEqual([]);
    expect(after.told).toEqual([]);
    expect(after.passed).toEqual([]);
  }, 30_000);

  it.each(REWRITES.map((rewrite, id) => ({ ...rewrite, id })))(
    "fails at step $step for $name",
    async ({ id, index, step, body }) => {
      const ran = await smoke(`smoke-rewrite-${id}`, {
        change: { kind: "rewrite", index, body },
        pauseMs: QUICK_PAUSE_MS,
      });

      expect(ran.outcome).toBe("failed");
      expect(ran.out).toMatch(new RegExp(`\\nFailed at step ${step}, `));
    },
    30_000,
  );
});
