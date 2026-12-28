import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CHECKS, type CheckName, runSuite } from "./suite-run.ts";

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

/** Changes the Worker's answer to one request, or passes it on. */
type Break = (operation: string, request: Request, answer: Response) => Promise<Response>;

async function suite(
  options: { readonly checks?: readonly CheckName[]; readonly broken?: Break; readonly clock?: () => number } = {},
): Promise<{ readonly outcome: string; readonly out: string; readonly told: readonly string[] }> {
  const lines: string[] = [];
  const told: string[] = [];
  const outcome = await runSuite({
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const answer = await exports.default.fetch(request.clone());
      const operation = new URL(request.url).pathname.split("/").at(-1) ?? "";
      return options.broken === undefined ? answer : options.broken(operation, request, answer);
    },
    baseUrl: `${ORIGIN}/`,
    ownerToken: OWNER_TOKEN,
    print: (line) => lines.push(line),
    tellOwner: (line) => told.push(line),
    ...(options.checks === undefined ? {} : { checks: options.checks }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return { outcome, out: lines.join("\n"), told };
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
  it("passes every check against the Worker, and prints no secret", async () => {
    const { outcome, out, told } = await suite();
    expect(outcome, out).toBe("passed");
    expect(out).toContain(`All ${CHECKS.length} checks passed.`);
    expect(out.match(/^\| [^|]+ \| pass \| \d+ s \|$/gm)?.length).toBe(CHECKS.length);
    expect(out).not.toContain(OWNER_TOKEN);
    expect(out).not.toContain(ORIGIN);
    expect(out).not.toMatch(/Bearer |pbs_|pbm_/);
    for (const line of told) expect(line).not.toContain(OWNER_TOKEN);
  }, 180_000);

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

  it("fails the limit check when the send past the bound is stored", async () => {
    let sends = 0;
    const { outcome, out } = await suite({
      checks: ["limit"],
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
  }, 90_000);

  it("fails the limit check when the refusal names another limit", async () => {
    const { outcome, out } = await suite({
      checks: ["limit"],
      broken: async (operation, _request, answer) =>
        operation === "send" && answer.status === 429
          ? rewritten(answer, (body) => {
              objectAt(body, "error").limit = "mail_not_taken";
            })
          : answer,
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("expected the limit sender_per_minute, got mail_not_taken");
  }, 90_000);

  it("says a burst that ran into the next minute shows nothing, and does not blame the limit", async () => {
    let sends = 0;
    const { outcome, out } = await suite({
      checks: ["limit"],
      // The minute turns as the 31st send is answered, which the limit then passes.
      clock: () => Date.now() + (sends > 30 ? 60_000 : 0),
      broken: async (operation, _request, answer) => {
        if (operation === "send") sends += 1;
        return answer;
      },
    });
    expect(outcome).toBe("failed");
    expect(failedAt(out)).toContain("the burst ran into the next clock minute");
  }, 90_000);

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
});
