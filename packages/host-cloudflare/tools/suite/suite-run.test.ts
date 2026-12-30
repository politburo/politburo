import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { SmokeFetch } from "../smoke/smoke-run.ts";
import { credentialsIn, setClock, slices } from "../smoke/smoke-test-support.ts";
import { burstWait, CHECKS, type CheckName, holdNeedMs, runSuite, WAKE_BOUND_MS, wokenBySend } from "./suite-run.ts";

// The release suite run against the Worker in the Workers runtime, through
// its own fetch, with no account, no network and no secret but the test
// configuration's own: the run CI makes on every change. Each break below
// changes one answer of the Worker's and shows the check that guards it fail,
// so a check that passes cannot be one that would pass whatever the answer.

const ORIGIN = "https://politburo.invalid";

function setting(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER_TOKEN = setting(env.OWNER_TOKEN, "OWNER_TOKEN");

// The older-sessions check runs CLIs as programs, which the Workers runtime cannot: `older.test.ts` runs it in Node.
const IN_WORKERS: readonly CheckName[] = CHECKS.filter((name) => name !== "older");

// The limit counts the server's clock minute, so its check waits for times of
// that minute: up to a minute and more of a real clock. The Worker runs in
// this runtime and reads the same `Date`, so a faked one moved by the check's
// waits stands in for both clocks, and the check runs in moments.
const FAKE_MINUTE = Date.UTC(2030, 0, 1, 0, 0);

async function moveClock(milliseconds: number): Promise<void> {
  vi.setSystemTime(Date.now() + milliseconds);
}

/** Changes the Worker's answer to one request, or passes it on. */
type Break = (operation: string, request: Request, answer: Response) => Promise<Response>;
/** Answers one request in the Worker's place, before it is sent, or leaves it to the Worker. */
type Stand = (operation: string, request: Request) => Promise<Response | undefined>;

async function suite(
  options: {
    readonly checks?: readonly CheckName[];
    readonly broken?: Break;
    readonly instead?: Stand;
    readonly clock?: () => number;
    /** How far into a clock minute of a faked clock the run starts; the clock is this runner's own when absent. */
    readonly minuteAt?: number;
  } = {},
): Promise<{
  readonly outcome: string;
  readonly out: string;
  readonly told: readonly string[];
  readonly answers: readonly string[];
}> {
  const lines: string[] = [];
  const told: string[] = [];
  const answers: string[] = [];
  const worker: SmokeFetch = async (url, init) => {
    const request = new Request(url, init);
    const operation = new URL(request.url).pathname.split("/").at(-1) ?? "";
    const stood = await options.instead?.(operation, request);
    if (stood !== undefined) return stood;
    const answer = await exports.default.fetch(request.clone());
    answers.push(await answer.clone().text());
    return options.broken === undefined ? answer : options.broken(operation, request, answer);
  };
  // The smoke run's clock, as its own tests set it, so its round trip is not this runner's speed with four checks beside it.
  const clock = setClock(0);
  const smoke = clock.fetch(worker);
  if (options.minuteAt !== undefined) vi.useFakeTimers({ toFake: ["Date"], now: FAKE_MINUTE + options.minuteAt });
  const outcome = await runSuite({
    fetch: (url, init) => (new URL(url).pathname.includes("-smoke/") ? smoke(url, init) : worker(url, init)),
    now: clock.now,
    baseUrl: `${ORIGIN}/`,
    ownerToken: OWNER_TOKEN,
    print: (line) => lines.push(line),
    tellOwner: (line) => told.push(line),
    checks: options.checks ?? IN_WORKERS,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.minuteAt === undefined ? {} : { minuteWait: moveClock }),
  }).finally(() => vi.useRealTimers());
  return { outcome, out: lines.join("\n"), told, answers };
}

/** A JSON answer with the same status and headers, its body changed by `change`. */
async function rewritten(answer: Response, change: (body: Record<string, unknown>) => void): Promise<Response> {
  const body: unknown = await answer.json();
  if (!isRecord(body)) throw new Error("The answer is no object");
  const changed: Record<string, unknown> = { ...body };
  change(changed);
  return new Response(JSON.stringify(changed), { status: answer.status, headers: answer.headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectAt(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = body[key];
  if (!isRecord(value)) throw new Error(`The answer has no ${key}`);
  return value;
}

function failedAt(out: string): string {
  const line = out.split("\n").find((each) => each.startsWith("Failed at step "));
  if (line === undefined) throw new Error(`No step failed:\n${out}`);
  return line;
}

describe("the release suite", () => {
  // Every check but the limit runs side by side on this runner's clock, as a release runs them: a faked clock
  // moved for the limit's minute failed the session and close checks. The limit check passes on its own, on a
  // faked minute in under a second, so it has 10 seconds, as its failing runs below have (#530).
  const passing: readonly {
    readonly checks: readonly CheckName[];
    readonly minuteAt?: number;
    readonly on: string;
    readonly timeout: number;
  }[] = [
    {
      checks: IN_WORKERS.filter((name) => name !== "limit"),
      on: "every check but the limit, side by side",
      timeout: 180_000,
    },
    { checks: ["limit"], minuteAt: 30_000, on: "the limit check, on a faked minute", timeout: 10_000 },
  ];
  for (const { checks, minuteAt, on, timeout } of passing) {
    it(`passes ${on} against the Worker, and prints no secret`, { timeout }, async () => {
      const { outcome, out, told, answers } = await suite({
        checks,
        ...(minuteAt === undefined ? {} : { minuteAt }),
      });
      expect(outcome, out).toBe("passed");
      expect(out).toContain(`All ${checks.length} checks passed.`);
      expect(out.match(/^\| [^|]+ \| pass \| \d+ s \|$/gm)?.length).toBe(checks.length);
      expect(out).not.toContain(ORIGIN);
      // The search finds what it looks for: from each team check's two report-ins, a code, a session token and a mailbox token,
      // and the people check's two tokens, the first and its renewal; the smoke run's are found too, but not counted.
      const credentials = credentialsIn(answers.filter((text) => text.startsWith("{"))).filter(
        (value) => value.length >= 32,
      );
      const teams = checks.filter((name) => name !== "smoke" && name !== "people").length;
      expect(credentials.length).toBeGreaterThanOrEqual(3 * 2 * teams + (checks.includes("people") ? 2 : 0));
      for (const secret of [OWNER_TOKEN, ...credentials]) {
        for (const part of slices(secret)) {
          expect(out).not.toContain(part);
          for (const line of told) expect(line).not.toContain(part);
        }
      }
    });
  }

  it("fails the session check when the sent mail names another state", async () => {
    const { outcome, out } = await suite({
      checks: ["session"],
      broken: async (operation, _request, answer) =>
        operation === "list_sent"
          ? rewritten(answer, (body) => {
              const result = objectAt(body, "result");
              const sent = result.sent;
              if (!Array.isArray(sent)) throw new Error("The answer lists nothing sent");
              result.sent = sent.map((entry: unknown) =>
                isRecord(entry) ? { ...entry, state: "receipt_acked" } : entry,
              );
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected the state done, got receipt_acked");
  }, 60_000);

  it("fails the session check before the send when the server has no ask for mail from the listener (#514)", async () => {
    const { outcome, out } = await suite({
      checks: ["session"],
      broken: async (operation, _request, answer) =>
        operation === "list_positions" && answer.status === 200
          ? rewritten(answer, (body) => {
              // As a server that holds no ask: each position's mail without the time it was last asked for.
              const positions = objectAt(body, "result").positions;
              if (!Array.isArray(positions)) return;
              for (const each of positions) if (isRecord(each) && isRecord(each.mail)) delete each.mail.lastAskedAt;
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      '"The worker\'s listener asks the server for mail": the server had no ask for mail from the listener',
    );
  }, 60_000);

  it("fails the session check when the send does not wake the listener, which the hold's end answers", async () => {
    let held = true;
    const { outcome, out } = await suite({
      checks: ["session"],
      broken: async (operation, request, answer) => {
        if (operation !== "receive" || !held) return answer;
        const body: unknown = await request.clone().json();
        if (typeof body !== "object" || body === null || !("wait" in body)) return answer;
        held = false;
        // As the hold's last look answers a listener the send did not wake: later, with the mail.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toMatch(
      /the listener was answered \d+ ms after the send, more than 1000 ms: the send did not wake it/,
    );
  }, 60_000);

  it("fails the session check's hold step with the fault, not the limit, when the hold is answered 500 (#514)", async () => {
    let holds = 0;
    const { outcome, out } = await suite({
      checks: ["session"],
      instead: async (operation, request) => {
        if (operation !== "receive") return undefined;
        const body: unknown = await request.clone().json();
        if (typeof body !== "object" || body === null || !("wait" in body)) return undefined;
        holds += 1;
        // The wake's hold goes to the Worker; the hold with nothing to answer is answered at once with a fault.
        return holds === 2 ? new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 }) : undefined;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('"A hold with nothing to answer lasts past the time the wake took"');
    expect(failedAt(out)).toContain("500");
    expect(failedAt(out)).not.toContain("hold limit is too short");
  }, 60_000);

  it("fails the session check when a held receive is not answered by the send", async () => {
    let held = true;
    const { outcome, out } = await suite({
      checks: ["session"],
      broken: async (operation, request, answer) => {
        if (operation !== "receive" || !held) return answer;
        const body: unknown = await request.clone().json();
        if (typeof body !== "object" || body === null || !("wait" in body)) return answer;
        held = false;
        return rewritten(answer, (changed) => {
          objectAt(changed, "result").notices = [];
        });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected the one notice of the send, got 0 notices");
  }, 60_000);

  it("fails the drain check when a draining session is not told to hand over", async () => {
    const { outcome, out } = await suite({
      checks: ["drain"],
      broken: async (operation, _request, answer) => {
        if (operation !== "receive") return answer;
        const headers = new Headers(answer.headers);
        headers.delete("politburo-drain");
        return new Response(answer.body, { status: answer.status, headers });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the answer does not tell the session to hand over");
  }, 60_000);

  it("fails the drain check when the message taken comes back too", async () => {
    const { outcome, out } = await suite({
      checks: ["drain"],
      broken: async (operation, _request, answer) =>
        operation === "list_returns"
          ? rewritten(answer, (body) => {
              const result = objectAt(body, "result");
              const returns = result.returns;
              if (!Array.isArray(returns)) throw new Error("The answer lists no returns");
              result.returns = [...returns, ...returns];
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected the one return of the second message, got 2 returns");
  }, 60_000);

  // The limit check's runs below wait on a faked minute and end in under a second (#530), so each has 10
  // seconds: a test made to wait for a real minute again fails at once on its timeout, and says why.
  it("fails the limit check when the send past the bound is stored", async () => {
    let sends = 0;
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      broken: async (operation, _request, answer) => {
        if (operation !== "send") return answer;
        sends += 1;
        return answer.status === 429
          ? new Response(JSON.stringify({ result: { message: "m", deliveries: ["d"] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(sends).toBe(31);
    expect(failedAt(out)).toContain("expected 429 send_limit_reached, got 200");
  }, 10_000);

  it("fails the limit's burst at its own step when one of its sends is refused, once every send has ended", async () => {
    let sends = 0;
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      broken: async (operation, _request, answer) => {
        if (operation !== "send") return answer;
        sends += 1;
        return sends === 3
          ? new Response(JSON.stringify({ error: "fault" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            })
          : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(sends).toBe(30);
    expect(failedAt(out)).toContain("The lead sends 30 messages, each stored");
  }, 10_000);

  it("fails the limit check when the refusal names another limit", async () => {
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      broken: async (operation, _request, answer) =>
        operation === "send" && answer.status === 429
          ? rewritten(answer, (body) => {
              objectAt(body, "error").limit = "mail_not_taken";
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected the limit sender_per_minute, got mail_not_taken");
  }, 10_000);

  it("says a burst that ran into the server's next minute shows nothing, and does not blame the limit", async () => {
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      // The server's minute turned as the 31st send was answered: its refusal names the minute after the next.
      broken: async (operation, _request, answer) =>
        operation === "send" && answer.status === 429
          ? rewritten(answer, (body) => {
              const error = objectAt(body, "error");
              if (typeof error.nextAt !== "number") throw new Error("The refusal names no time");
              error.nextAt += 60_000;
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the burst ran into the server's next clock minute");
  }, 10_000);

  it("says a burst whose last send was stored in the server's next minute shows nothing, and does not blame the limit", async () => {
    let stored = "";
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      // The commoner crossing: the minute turned before the 31st send, so it is stored, dated a minute on.
      broken: async (operation, _request, answer) => {
        if (operation !== "send") return answer;
        if (answer.status === 200) {
          stored = await answer.clone().text();
          return answer;
        }
        const headers = new Headers(answer.headers);
        headers.set("date", new Date(Date.now() + 60_000).toUTCString());
        return new Response(stored, { status: 200, headers });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the burst ran into the server's next clock minute");
  }, 10_000);

  it("fails the limit check as a broken limit when the refusal names another limit, with its own time", async () => {
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      broken: async (operation, _request, answer) =>
        operation === "send" && answer.status === 429
          ? rewritten(answer, (body) => {
              const error = objectAt(body, "error");
              if (typeof error.nextAt !== "number") throw new Error("The refusal names no time");
              error.limit = "pair_per_hour";
              error.nextAt += 3_600_000;
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected the limit sender_per_minute, got pair_per_hour");
  }, 10_000);

  it("fails the limit check when the send after the limit is answered with no delivery", async () => {
    let refused = false;
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      broken: async (operation, _request, answer) => {
        if (operation !== "send") return answer;
        if (answer.status === 429) refused = true;
        else if (refused && answer.status === 200)
          return rewritten(answer, (body) => {
            objectAt(body, "result").deliveries = [];
          });
        return answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected one delivery, got 0");
  }, 10_000);

  it("fails the limit check when the refusal names a time other than the next minute's start", async () => {
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      broken: async (operation, _request, answer) =>
        operation === "send" && answer.status === 429
          ? rewritten(answer, (body) => {
              const error = objectAt(body, "error");
              if (typeof error.nextAt !== "number") throw new Error("The refusal names no time");
              error.nextAt += 45_000;
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toMatch(/expected the time to send again to be the next minute's start, \d+, got \d+/);
  }, 10_000);

  it("passes the limit check with this machine's clock 3 seconds ahead of the server's, read from its Date header", async () => {
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      clock: () => Date.now() + 3_000,
      // As Cloudflare's edge sends it, with the server's time, where the Workers runtime alone sends none.
      broken: async (_operation, _request, answer) => {
        if (answer.headers.has("date")) return answer;
        const headers = new Headers(answer.headers);
        headers.set("date", new Date().toUTCString());
        return new Response(answer.body, { status: answer.status, headers });
      },
    });
    expect(outcome, out).toBe("passed");
  }, 10_000);

  it("starts the limit's burst at once inside its window of the server's minute, and waits outside it", () => {
    expect(burstWait(1_999)).toBe(1);
    expect(burstWait(2_000)).toBe(0);
    expect(burstWait(10_000)).toBe(0);
    expect(burstWait(10_001)).toBe(51_999);
  });

  it("takes a listener answered within the wake bound as woken, at the platform's longer bound and one past it (#549)", () => {
    expect(wokenBySend({ answeredAfterMs: 5_000, wakeBoundMs: 5_000 })).toBe(true);
    expect(wokenBySend({ answeredAfterMs: 5_001, wakeBoundMs: 5_000 })).toBe(false);
    // Every run but the platform's keeps a second.
    expect(wokenBySend({ answeredAfterMs: WAKE_BOUND_MS, wakeBoundMs: WAKE_BOUND_MS })).toBe(true);
    expect(wokenBySend({ answeredAfterMs: WAKE_BOUND_MS + 1, wakeBoundMs: WAKE_BOUND_MS })).toBe(false);
  });

  it("asks a hold to last past the wake bound it is judged by, and its margin", () => {
    expect(holdNeedMs({ heldAtSendMs: 6_500, wakeBoundMs: 5_000 })).toBe(12_500);
    expect(holdNeedMs({ heldAtSendMs: 6_500, wakeBoundMs: WAKE_BOUND_MS })).toBe(8_500);
  });

  it("sends the limit's burst side by side, so slow answers do not carry it into the next minute (#549)", async () => {
    // Each of the burst's sends waits before it reaches the Worker until all thirty have been made, so no answer's
    // speed enters the count. Sends made one after another leave the first waiting with one made, and the test's
    // timeout fails it.
    let arrived = 0;
    let all: () => void = () => {};
    const allArrived = new Promise<void>((resolve) => {
      all = resolve;
    });
    const { outcome, out } = await suite({
      checks: ["limit"],
      minuteAt: 30_000,
      instead: async (operation) => {
        if (operation === "send" && arrived < 30) {
          arrived += 1;
          if (arrived === 30) all();
          await allArrived;
        }
        return undefined;
      },
    });
    expect(outcome, out).toBe("passed");
    expect(arrived).toBe(30);
  }, 30_000);

  it("fails the session check where the hold lasts past the wake only when timed from the server's record of the ask", async () => {
    // The first look that finds the ask is answered late, while the receive already holds: timed from that answer,
    // the hold's need is three seconds, inside the test Worker's five; timed from the receive, it is past five.
    let receiving = false;
    let delayed = false;
    const { outcome, out } = await suite({
      checks: ["session"],
      // A receive that waits is answered only once its hold ends, so it is marked as it is asked.
      instead: async (operation) => {
        if (operation === "receive") receiving = true;
        return undefined;
      },
      broken: async (operation, _request, answer) => {
        if (
          operation === "list_positions" &&
          receiving &&
          !delayed &&
          (await answer.clone().text()).includes("lastAskedAt")
        ) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        }
        return answer;
      },
    });
    expect(delayed).toBe(true);
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("A hold with nothing to answer lasts past the time the wake took");
  }, 30_000);

  it("fails a check, and runs the others on, when an apply's answer lacks a position", async () => {
    const { outcome, out } = await suite({
      checks: ["session", "close"],
      broken: async (operation, request, answer) =>
        operation === "apply_topology" && new URL(request.url).pathname.includes("-session/")
          ? rewritten(answer, (body) => {
              const result = objectAt(body, "result");
              const positions = result.positions;
              if (!Array.isArray(positions)) throw new Error("The answer lists no positions");
              result.positions = positions.filter((each: unknown) => !(isRecord(each) && each.key === "suite/lead"));
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the topology has no position lead");
    expect(out).toContain("| Closing a workspace and opening it | pass |");
  }, 60_000);

  it("fails the close check when a listener is not told the workspace is closed", async () => {
    const { outcome, out } = await suite({
      checks: ["close"],
      broken: async (operation, _request, answer) => {
        if (operation !== "receive" || answer.status !== 403) return answer;
        return new Response(JSON.stringify({ result: { notices: [], next: 0 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected 403 workspace_closed with stop, got 200");
  }, 60_000);

  it("fails the close check when a send is stored while the workspace is closed", async () => {
    const { outcome, out } = await suite({
      checks: ["close"],
      broken: async (operation, _request, answer) =>
        operation === "send" && answer.status === 403
          ? new Response(JSON.stringify({ result: { message: "m", deliveries: ["d"] } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected 403 workspace_closed, got 200");
  }, 60_000);

  it("fails the smoke check when the smoke run fails, and runs the other checks on", async () => {
    const { outcome, out } = await suite({
      checks: ["smoke", "session"],
      // The smoke run's own workspace alone, so the session check's requests pass.
      broken: async (operation, request, answer) =>
        operation === "fetch" && new URL(request.url).pathname.includes("-smoke/")
          ? new Response("not JSON", { status: 500 })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(out).toContain("| The smoke run, whole | FAIL |");
    expect(out).toContain("| A session joins, listens, reads, acks and sends | pass |");
    expect(out).toContain("1 of 2 checks failed.");
  }, 120_000);

  it("fails the people check if an admin could grant themselves ownership", async () => {
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) =>
        operation === "bind_role" && answer.status === 403 ? new Response("{}", { status: 200 }) : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected 403 role_binding_not_owner, got 200");
    expect(out).toContain("The owner removes the person the failed check added");
  }, 60_000);

  it("fails the people check when a second workspace past the allowance is made", async () => {
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, request, answer) =>
        operation === "apply_topology" && answer.status === 403 && new URL(request.url).pathname.includes("-people-2/")
          ? new Response(JSON.stringify({ result: { version: 1 } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      'Failed at step 4, "A second workspace is refused, past the person\'s allowance": expected 403 workspace_allowance_reached, got 200',
    );
    expect(out).toMatch(/\| 5 \| The owner removes the person the failed check added \| pass \|/);
    // The clean-up's row stays in the table, above the line that says where the check failed.
    expect(out.indexOf("| 5 | The owner removes")).toBeLessThan(out.indexOf("Failed at step 4"));
  }, 60_000);

  it("asks for the removal again when the first one's request fails", async () => {
    let removals = 0;
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation !== "remove_person") return answer;
        removals += 1;
        return removals === 1 ? new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 }) : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("The owner removes the person, and the removal closes both its workspaces");
    expect(out).toMatch(/\| The owner removes the person the failed check added \| pass \|/);
  }, 60_000);

  it("removes the person an add made when the add's answer is lost (#514)", async () => {
    let adds = 0;
    let made: unknown;
    const removals: unknown[] = [];
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, request, answer) => {
        if (operation === "remove_person") {
          const body: unknown = await request.clone().json();
          if (isRecord(body)) removals.push(body.person);
        }
        if (operation !== "add_person") return answer;
        adds += 1;
        if (adds > 1) return answer;
        // The person is added, and the answer that names them never arrives.
        const body: unknown = await answer.json();
        if (isRecord(body)) made = objectAt(body, "result").person;
        return new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('Failed at step 1, "The owner adds a person, allowed no workspace"');
    expect(out).toMatch(/\| 2 \| The owner removes the person an unanswered add may have made \| pass \|/);
    expect(adds).toBe(2);
    expect(typeof made).toBe("string");
    // Every page of the removal names the person the first add made.
    expect(removals.length).toBeGreaterThan(0);
    expect(removals.every((person) => person === made)).toBe(true);
  }, 60_000);

  it("removes the person an add made when the add's answer and the next are lost, trying again a pause apart (#514)", async () => {
    let adds = 0;
    let made: unknown;
    const removals: unknown[] = [];
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, request, answer) => {
        if (operation === "remove_person") {
          const body: unknown = await request.clone().json();
          if (isRecord(body)) removals.push(body.person);
        }
        if (operation !== "add_person") return answer;
        adds += 1;
        if (adds > 3) return answer;
        // As a server restarting: the add and the clean-up's first two adds again are answered with a fault.
        const body: unknown = await answer.json();
        if (isRecord(body)) made = objectAt(body, "result").person;
        return new Response(JSON.stringify({ error: { code: "fault" } }), { status: 503 });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('Failed at step 1, "The owner adds a person, allowed no workspace"');
    expect(out).toMatch(/\| 2 \| The owner removes the person an unanswered add may have made \| pass \|/);
    expect(adds).toBe(4);
    expect(removals.length).toBeGreaterThan(0);
    expect(removals.every((person) => person === made)).toBe(true);
  }, 60_000);

  it("removes the person an add's answer names when the rest of the answer does not parse (#514)", async () => {
    let adds = 0;
    let made: unknown;
    const removals: unknown[] = [];
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, request, answer) => {
        if (operation === "remove_person") {
          const body: unknown = await request.clone().json();
          if (isRecord(body)) removals.push(body.person);
        }
        if (operation !== "add_person") return answer;
        adds += 1;
        // The person is added, and the answer names them but lacks their token.
        return rewritten(answer, (body) => {
          const result = objectAt(body, "result");
          made = result.person;
          delete result.token;
        });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('Failed at step 1, "The owner adds a person, allowed no workspace"');
    expect(out).toMatch(/\| 2 \| The owner removes the person an unanswered add may have made \| pass \|/);
    // The answer named the person, so no add is sent again to learn who it was.
    expect(adds).toBe(1);
    expect(typeof made).toBe("string");
    expect(removals.length).toBeGreaterThan(0);
    expect(removals.every((person) => person === made)).toBe(true);
  }, 60_000);

  it("counts the person removed when the removal is made but its answer is lost, as the list of people shows (#514)", async () => {
    let adds = 0;
    let removals = 0;
    let listed = 0;
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation === "list_people") listed += 1;
        if (operation === "remove_person") {
          removals += 1;
          // The person is removed, and no answer that says so arrives.
          return new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 });
        }
        if (operation !== "add_person") return answer;
        adds += 1;
        return adds === 1 ? new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 }) : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('Failed at step 1, "The owner adds a person, allowed no workspace"');
    expect(out).toMatch(/\| 2 \| The owner removes the person an unanswered add may have made \| pass \|/);
    // Once the second add named the person, no add was sent again.
    expect(adds).toBe(2);
    expect(removals).toBe(4);
    expect(listed).toBe(1);
  }, 60_000);

  it("fails the clean-up when every removal fails and the person is not removed (#514)", async () => {
    let adds = 0;
    let removals = 0;
    const { outcome, out } = await suite({
      checks: ["people"],
      instead: async (operation) => {
        if (operation === "remove_person") {
          removals += 1;
          return new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 });
        }
        if (operation !== "add_person") return undefined;
        adds += 1;
        return adds === 1 ? new Response(JSON.stringify({ error: { code: "fault" } }), { status: 500 }) : undefined;
      },
    });
    expect(outcome).toBe("failed");
    expect(out).toMatch(/\| 2 \| The owner removes the person an unanswered add may have made \| FAIL \|/);
    expect(removals).toBe(4);
  }, 60_000);

  it("removes nobody when the add is refused, as a refusal made nobody (#514)", async () => {
    let adds = 0;
    let removals = 0;
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation === "remove_person") removals += 1;
        if (operation !== "add_person") return answer;
        adds += 1;
        return new Response(JSON.stringify({ error: { code: "name_invalid" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain('Failed at step 1, "The owner adds a person, allowed no workspace"');
    expect(out).not.toContain("The owner removes the person an unanswered add may have made");
    expect(adds).toBe(1);
    expect(removals).toBe(0);
  }, 60_000);

  it("passes the people check when only another run's workspace did not answer the removal", async () => {
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) =>
        operation === "remove_person" && answer.status === 200
          ? await rewritten(answer, (body) => {
              if (!isRecord(body.result)) return;
              body.result = { ...body.result, unanswered: ["suite-another-run-people"] };
            })
          : answer,
    });
    expect(outcome, out).toBe("passed");
  }, 60_000);

  it("fails the people check when the removal closes neither of the person's workspaces", async () => {
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) =>
        operation === "remove_person" && answer.status === 200
          ? await rewritten(answer, (body) => {
              if (!isRecord(body.result) || !Array.isArray(body.result.workspaces)) return;
              const workspaces: unknown[] = body.result.workspaces;
              body.result = {
                ...body.result,
                workspaces: workspaces.map((each) => (isRecord(each) ? { ...each, closes: undefined } : each)),
              };
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the removal does not close suite-");
  }, 60_000);

  it("fails the people check when a person who may not raise a limit raises one", async () => {
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation !== "apply_topology" || answer.status !== 403) return answer;
        const body: unknown = await answer.clone().json();
        return isRecord(body) && isRecord(body.error) && body.error.code === "limit_not_yours_to_raise"
          ? await rewritten(answer, (changed) => {
              changed.error = { code: "topology_invalid" };
            })
          : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      'Failed at step 5, "Raising a limit is refused, as the person may not raise one": expected 403 limit_not_yours_to_raise, got 403 topology_invalid',
    );
  }, 60_000);

  it("fails the people check when the raise alone is let through", async () => {
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation !== "apply_topology" || answer.status !== 403) return answer;
        const body: unknown = await answer.clone().json();
        return isRecord(body) && isRecord(body.error) && body.error.code === "limit_not_yours_to_raise"
          ? new Response(JSON.stringify({ result: { version: 2 } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      'Failed at step 5, "Raising a limit is refused, as the person may not raise one": expected 403 limit_not_yours_to_raise, got 200',
    );
  }, 60_000);

  it("fails the people check when a renewed person's earlier token is still served", async () => {
    let renewed = false;
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation === "renew_person") renewed = true;
        return renewed && operation === "list_positions" && answer.status === 401
          ? new Response(JSON.stringify({ result: { positions: [], next: 0, more: false } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      'Failed at step 10, "The earlier token reads as nobody\'s": expected 401 caller_unidentified, as for a token nobody holds, got 200',
    );
  }, 60_000);

  it("fails the people check when a removed person's token is still served", async () => {
    let removed = false;
    const { outcome, out } = await suite({
      checks: ["people"],
      broken: async (operation, _request, answer) => {
        if (operation === "remove_person") removed = true;
        return removed && operation === "list_positions" && answer.status === 401
          ? new Response(JSON.stringify({ result: { positions: [], next: 0, more: false } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain(
      "\"The removed person's token reads as nobody's\": expected 401 caller_unidentified",
    );
  }, 60_000);
});
