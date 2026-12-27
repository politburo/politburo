import { createServer } from "node:http";
import {
  appliedTopologyAnswer,
  CHARTER_CHANGED,
  CHARTER_HEADER,
  CHARTER_READS,
  issuedMailboxTokenAnswer,
  LIMITS_HEADER,
  LIMITS_READS,
  NAMES_HEADER,
  NAMES_READS,
  RETURNS_HEADER,
  RETURNS_READS,
  SESSION_LINK_HEADER,
  SESSIONS_HEADER,
  SESSIONS_READS,
  Secret,
  type SessionLink,
  sessionLink,
} from "@politburo/core";
import {
  type Interception,
  type LoopbackServer,
  loopbackServer,
  type SeenRequest,
} from "@politburo/core/test-support/http-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceId } from "../configuration/configuration.ts";
import { type CallResult, call, callRetrying, ERROR_CODE_MAX_LENGTH, RETRY_WAITS } from "./client.ts";

/**
 * Where nothing listens, on Linux: a connection to port 0 is refused, and no server can listen there, since one that
 * asks for port 0 is given a free port. A port a server of the test's own gave up can be taken by another test's
 * server before the call (#404). Elsewhere a connection to port 0 fails before it is made, with another error, so
 * the test falls back to the port it gave up, and the race can come back there; CI, on Linux, never falls back. The
 * Fetch standard counts port 0 among its bad ports, and an undici that does too would refuse the call before
 * connecting, with no ECONNREFUSED; Node's up to 8.14.1 does not.
 */
const NOTHING_LISTENS: string | undefined = process.platform === "linux" ? "http://127.0.0.1:0" : undefined;

// The client against the core over real HTTP on the loopback: each kind of
// ending from a real route where one gives it, and from an answer the test
// makes where none can.

let server: LoopbackServer;
let intercept: ((seen: SeenRequest, count: number) => Interception | undefined) | undefined;

beforeEach(async () => {
  intercept = undefined;
  server = await loopbackServer({ intercept: (seen, count) => intercept?.(seen, count) });
  server.world("acme").host.identity.signIn("ada-credential", "ada");
});
afterEach(() => server.close());

const acme = () => {
  const workspace = workspaceId("acme");
  if (!workspace.ok) throw new Error("acme is a workspace id");
  return { base: server.url, workspace: workspace.value };
};

const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function apply(commandId: string, document: unknown = DOCUMENT): Promise<CallResult<unknown>> {
  return call({
    server: acme(),
    operation: "apply_topology",
    body: { commandId, topology: "build", baseVersion: 0, document },
    credential: { kind: "none" },
    answer: appliedTopologyAnswer,
  });
}

const answerWith = (status: number, body: string, contentType?: string): Interception =>
  contentType === undefined ? { kind: "answer", status, body } : { kind: "answer", status, body, contentType };

describe("the client", () => {
  it("posts JSON to {base}/w/{workspace}/v1/{operation} and reads the result with the operation's schema", async () => {
    intercept = (seen) =>
      seen.headers.authorization === undefined
        ? undefined
        : answerWith(200, JSON.stringify({ result: { topology: "build", version: 1, positions: [] } }));

    const result = await call({
      server: acme(),
      operation: "apply_topology",
      body: { commandId: "c-1", topology: "build", baseVersion: 0, document: DOCUMENT },
      credential: { kind: "owner", token: new Secret("owner-token") },
      answer: appliedTopologyAnswer,
    });

    expect(result).toEqual({ kind: "ok", value: { topology: "build", version: 1, positions: [] } });
    expect(server.seen[0]).toEqual({
      method: "POST",
      path: "/w/acme/v1/apply_topology",
      headers: expect.objectContaining({
        "content-type": "application/json",
        accept: "application/json",
        authorization: "Owner owner-token",
      }),
      body: JSON.stringify({ commandId: "c-1", topology: "build", baseVersion: 0, document: DOCUMENT }),
    });
  });

  it("sends a session's or a listener's token as Bearer, and no header for none", async () => {
    intercept = () => answerWith(200, JSON.stringify({ result: { text: "t", validUntil: 1 } }));
    const issue = (credential: Parameters<typeof call>[0]["credential"]) =>
      call({
        server: acme(),
        operation: "issue_mailbox_token",
        body: {},
        credential,
        answer: issuedMailboxTokenAnswer,
      });

    await issue({ kind: "bearer", token: new Secret("session-token") });
    await issue({ kind: "none" });

    expect(server.seen.map((seen) => seen.headers.authorization)).toEqual(["Bearer session-token", undefined]);
  });

  it("sends a person token as Person, as a host from #420 takes it", async () => {
    intercept = () => answerWith(200, JSON.stringify({ result: { text: "t", validUntil: 1 } }));

    await call({
      server: acme(),
      operation: "issue_mailbox_token",
      body: {},
      credential: { kind: "person", token: new Secret("pbp1.p-cy.1.code") },
      answer: issuedMailboxTokenAnswer,
    });

    expect(server.seen.map((seen) => seen.headers.authorization)).toEqual(["Person pbp1.p-cy.1.code"]);
  });

  it("sends a session's link in its header with a token or none, never with an owner's or a person's, and the body as it was", async () => {
    const checked = sessionLink("https://example.test/code/session_one");
    if (!checked.ok) throw new Error("The link checks");
    const link: SessionLink = checked.value;
    intercept = () => answerWith(200, JSON.stringify({ result: { text: "t", validUntil: 1 } }));
    const issue = (credential: Parameters<typeof call>[0]["credential"], linked: "linked" | "unlinked") =>
      call({
        server: linked === "linked" ? { ...acme(), link } : acme(),
        operation: "issue_mailbox_token",
        body: { kept: "as it was" },
        credential,
        answer: issuedMailboxTokenAnswer,
      });

    await issue({ kind: "bearer", token: new Secret("session-token") }, "linked");
    await issue({ kind: "none" }, "linked");
    await issue({ kind: "owner", token: new Secret("owner-token") }, "linked");
    await issue({ kind: "person", token: new Secret("pbp1.p-cy.1.code") }, "linked");
    await issue({ kind: "bearer", token: new Secret("session-token") }, "unlinked");

    expect(server.seen.map((seen) => seen.headers[SESSION_LINK_HEADER])).toEqual([
      link,
      link,
      undefined,
      undefined,
      undefined,
    ]);
    expect(server.seen.map((seen) => seen.body)).toEqual(Array(5).fill(JSON.stringify({ kept: "as it was" })));
  });

  it("keeps a path in the base and drops nothing else", async () => {
    intercept = () => answerWith(404, JSON.stringify({ error: { code: "route_unknown" } }));

    await call({
      server: { ...acme(), base: `${server.url}/behind/a/prefix` },
      operation: "issue_mailbox_token",
      body: {},
      credential: { kind: "none" },
      answer: issuedMailboxTokenAnswer,
    });

    expect(server.seen[0]?.path).toBe("/behind/a/prefix/w/acme/v1/issue_mailbox_token");
  });

  it("gives a real refusal its code and its other fields", async () => {
    const result = await call({
      server: acme(),
      operation: "apply_topology",
      body: { commandId: "c-1", topology: "build", baseVersion: 0, unknown: true },
      credential: { kind: "none" },
      answer: appliedTopologyAnswer,
    });

    expect(result).toEqual({ kind: "refused", status: 401, code: "caller_unidentified", fields: {} });
  });

  it("gives a refusal's fields, such as the path of a request the server could not read", async () => {
    intercept = () => answerWith(400, JSON.stringify({ error: { code: "request_invalid", path: ["document"] } }));

    expect(await apply("c-1")).toEqual({
      kind: "refused",
      status: 400,
      code: "request_invalid",
      fields: { path: ["document"] },
    });
  });

  it("gives a stop for a refusal that carries stop", async () => {
    intercept = () => answerWith(401, JSON.stringify({ error: { code: "session_replaced", stop: true } }));

    expect(await apply("c-1")).toEqual({ kind: "stop", code: "session_replaced" });
  });

  it("gives a fault for a 500, whatever its body", async () => {
    intercept = () => answerWith(500, JSON.stringify({ error: { code: "fault" } }));
    expect(await apply("c-1")).toEqual({ kind: "fault", status: 500, reason: "the server answered 500 fault" });

    intercept = () => answerWith(502, JSON.stringify({ error: { code: "session_replaced", stop: true } }));
    expect(await apply("c-2")).toEqual({
      kind: "fault",
      status: 502,
      reason: "the server answered 502 session_replaced",
    });
  });

  it("gives a fault for the host's 503 host_unavailable, with a sentence that says it is passing", async () => {
    intercept = () => answerWith(503, JSON.stringify({ error: { code: "host_unavailable" } }));

    expect(await apply("c-1")).toEqual({
      kind: "fault",
      status: 503,
      reason:
        "the server answered 503 host_unavailable, which the server gives while it restarts; asking again shortly is expected to work",
    });
  });

  it("gives a fault for the core's 503 topology_start_unknown, with a sentence that says it stored nothing and is passing", async () => {
    intercept = () => answerWith(503, JSON.stringify({ error: { code: "topology_start_unknown" } }));

    expect(await apply("c-1")).toEqual({
      kind: "fault",
      status: 503,
      reason:
        "the server answered 503 topology_start_unknown, which the server gives while it cannot tell whether you may start a topology; this answer stored nothing, and asking again shortly is expected to work",
      storedNothing: true,
    });
  });

  it("gives a fault for the core's 503 limit_raise_unknown, with its own sentence, that it stored nothing and is passing (#470)", async () => {
    intercept = () => answerWith(503, JSON.stringify({ error: { code: "limit_raise_unknown" } }));

    expect(await apply("c-1")).toEqual({
      kind: "fault",
      status: 503,
      reason:
        "the server answered 503 limit_raise_unknown, which the server gives while it cannot tell whether this workspace may raise a limit on sending above its default, as the file does; a file that raises none goes on meanwhile; this answer stored nothing, and asking again shortly is expected to work",
      storedNothing: true,
    });
  });

  it("gives a fault for an answer the schemas do not read", async () => {
    const cases: readonly [Interception, string][] = [
      [
        answerWith(502, "<html>Bad gateway</html>", "text/html"),
        "the server answered 502 with a body that is not JSON",
      ],
      [
        answerWith(200, JSON.stringify({ result: { topology: "build" } })),
        "the server's answer is not one this command reads",
      ],
      [
        answerWith(200, JSON.stringify({ topology: "build", version: 1, positions: [] })),
        "the server's answer is not one this command reads",
      ],
      [
        answerWith(403, JSON.stringify({ message: "forbidden" })),
        "the server answered 403 with no error this command reads",
      ],
      [
        answerWith(403, JSON.stringify({ error: { code: "" } })),
        "the server answered 403 with no error this command reads",
      ],
      [
        answerWith(302, JSON.stringify({ error: { code: "moved" } })),
        "the server answered 302 with no error this command reads",
      ],
    ];
    for (const [answer, reason] of cases) {
      intercept = () => answer;
      const status = answer.kind === "answer" ? answer.status : 0;
      expect(await apply(`c-${reason.length}`)).toEqual({ kind: "fault", status, reason });
    }
  });

  it("passes over a key it does not know in an answer, at the envelope and in the result, so a server's new field needs no new CLI", async () => {
    intercept = () =>
      answerWith(
        200,
        JSON.stringify({
          result: {
            topology: "build",
            version: 1,
            positions: [{ id: "p-1", key: "payments/lead", since: 4 }],
            told: true,
          },
          served: "later",
        }),
      );

    expect(await apply("c-unknown")).toEqual({
      kind: "ok",
      value: { topology: "build", version: 1, positions: [{ id: "p-1", key: "payments/lead" }] },
    });
  });

  it("passes over a key it does not know in a refusal, beside the error and in it", async () => {
    intercept = () =>
      answerWith(409, JSON.stringify({ error: { code: "version_conflict", current: 2 }, hint: "later" }));

    expect(await apply("c-refusal")).toEqual({
      kind: "refused",
      status: 409,
      code: "version_conflict",
      fields: { current: 2 },
    });
  });

  it("still gives a fault for an answer that lacks a key it needs or holds one of the wrong kind, whatever else it holds", async () => {
    const answers = [
      { result: { topology: "build", positions: [], told: true } },
      { result: { topology: "build", version: "1", positions: [] } },
      { result: { topology: "build", version: 1, positions: [{ key: "payments/lead" }] } },
      { told: true },
    ];
    for (const [index, body] of answers.entries()) {
      intercept = () => answerWith(200, JSON.stringify(body));
      expect(await apply(`c-needed-${index}`)).toEqual({
        kind: "fault",
        status: 200,
        reason: "the server's answer is not one this command reads",
      });
    }
  });

  it("says a session's charter changed when the answer carries the charter header, and nothing when it does not", async () => {
    const body = JSON.stringify({ result: { topology: "build", version: 1, positions: [] } });
    intercept = (_seen, count) =>
      count === 1
        ? { kind: "answer", status: 200, body, headers: { [CHARTER_HEADER]: CHARTER_CHANGED } }
        : count === 2
          ? { kind: "answer", status: 200, body, headers: { [CHARTER_HEADER]: "other" } }
          : answerWith(200, body);

    const results = [await apply("c-told"), await apply("c-other"), await apply("c-none")];

    expect(results.map((result) => result.kind === "ok" && result.charterChanged)).toEqual([
      true,
      undefined,
      undefined,
    ]);
  });

  it("says in every request that it reads the charter header, so a receive that tells it is not held", async () => {
    await apply("c-reads");

    expect(server.seen.at(-1)?.headers[CHARTER_HEADER]).toBe(CHARTER_READS);
  });

  it("says in every request that it reads returns, so a receive and a report-in give them", async () => {
    await apply("c-returns");

    expect(server.seen.at(-1)?.headers[RETURNS_HEADER]).toBe(RETURNS_READS);
  });

  it("says in every request that it reads names, so a fetch gives a position sender's key", async () => {
    await apply("c-names");

    expect(server.seen.at(-1)?.headers[NAMES_HEADER]).toBe(NAMES_READS);
  });

  it("says in every request that it reads mail sent to one session, so a fetch of a return may tell it (#360)", async () => {
    await apply("c-sessions");

    expect(server.seen.at(-1)?.headers[SESSIONS_HEADER]).toBe(SESSIONS_READS);
  });

  it("says in every request that it reads a plan's change of limits, so a plan names it (#381, step 3)", async () => {
    await apply("c-limits");

    expect(server.seen.at(-1)?.headers[LIMITS_HEADER]).toBe(LIMITS_READS);
  });

  it("reads a code of the core's shape, up to the bound, and of digits too", async () => {
    for (const code of ["a".repeat(ERROR_CODE_MAX_LENGTH), "code_2", "9"]) {
      intercept = () => answerWith(409, JSON.stringify({ error: { code } }));
      expect(await apply(`c-${code.length}`)).toEqual({ kind: "refused", status: 409, code, fields: {} });
    }
  });

  it("gives a fault that does not repeat it for a code not of the core's shape, at any status", async () => {
    const codes = [
      "a".repeat(ERROR_CODE_MAX_LENGTH + 1),
      "screen\u001b[2J",
      "csi\u009b2J",
      "del\u007f",
      "Upper",
      "with-dash",
      "with space",
      "line\nbreak",
      "café",
    ];
    let id = 0;
    for (const code of codes) {
      for (const [status, error] of [
        [409, { code }],
        [401, { code, stop: true }],
        [500, { code }],
      ] as const) {
        intercept = () => answerWith(status, JSON.stringify({ error }));
        id += 1;
        expect(await apply(`c-${id}`)).toEqual({
          kind: "fault",
          status,
          reason: `the server answered ${status} with no error this command reads`,
        });
      }
    }
  });

  it("follows no redirect, so a body that may hold a code goes nowhere else", async () => {
    const elsewhere = await loopbackServer();
    try {
      for (const status of [301, 302, 307, 308]) {
        intercept = () => ({
          kind: "answer",
          status,
          body: JSON.stringify({ error: { code: "moved" } }),
          headers: { location: `${elsewhere.url}/w/acme/v1/apply_topology` },
        });
        expect(await apply(`c-${status}`)).toEqual({
          kind: "fault",
          status,
          reason: `the server answered ${status} with no error this command reads`,
        });
      }
      expect(elsewhere.seen).toEqual([]);
    } finally {
      await elsewhere.close();
    }
  });

  it("gives a network failure when the connection drops, when nothing listens and when the call times out", async () => {
    intercept = () => ({ kind: "drop" });
    expect(await apply("c-1")).toEqual({
      kind: "network",
      reason: expect.stringMatching(/^the server could not be reached/),
    });

    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const address = silent.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    const timedOut = await call({
      server: { ...acme(), base: `http://127.0.0.1:${address.port}` },
      operation: "issue_mailbox_token",
      body: {},
      credential: { kind: "none" },
      answer: issuedMailboxTokenAnswer,
      timeout: 100,
    });
    silent.closeAllConnections();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
    expect(timedOut).toEqual({ kind: "network", reason: "the call timed out" });

    const refused = await call({
      server: { ...acme(), base: NOTHING_LISTENS ?? `http://127.0.0.1:${address.port}` },
      operation: "issue_mailbox_token",
      body: {},
      credential: { kind: "none" },
      answer: issuedMailboxTokenAnswer,
    });
    expect(refused).toEqual({ kind: "network", reason: "the server could not be reached (ECONNREFUSED)" });
  });

  it("never puts the credential or the body in what it returns", async () => {
    const endings: Interception[] = [
      answerWith(500, JSON.stringify({ error: { code: "fault" } })),
      answerWith(200, "not json"),
      answerWith(401, JSON.stringify({ error: { code: "session_token_invalid" } })),
      { kind: "drop" },
    ];
    for (const ending of endings) {
      intercept = () => ending;
      const result = await call({
        server: acme(),
        operation: "send",
        body: { commandId: "c-1", body: "the-body-text" },
        credential: { kind: "bearer", token: new Secret("the-token-text") },
        answer: appliedTopologyAnswer,
      });
      expect(JSON.stringify(result)).not.toMatch(/the-body-text|the-token-text/);
    }
  });
});

describe("retrying", () => {
  const retried = (waits: number[]) =>
    callRetrying(
      {
        server: acme(),
        operation: "apply_topology",
        body: { commandId: "c-1", topology: "build", baseVersion: 0, document: DOCUMENT },
        credential: { kind: "none" },
        answer: appliedTopologyAnswer,
      },
      (milliseconds) => {
        waits.push(milliseconds);
        return Promise.resolve();
      },
    );

  it("calls again after a fault of 500 or more or a network failure, with the same body, three times in all", async () => {
    intercept = (_seen, count) =>
      count === 1 ? answerWith(500, JSON.stringify({ error: { code: "fault" } })) : { kind: "drop" };
    const waits: number[] = [];

    const result = await retried(waits);

    expect(result.kind).toBe("network");
    expect(waits).toEqual(RETRY_WAITS);
    expect(server.seen).toHaveLength(3);
    expect(new Set(server.seen.map((seen) => seen.body)).size).toBe(1);
  });

  it("keeps the fault's word that nothing was stored only when every try was so answered", async () => {
    const startUnknown = () => answerWith(503, JSON.stringify({ error: { code: "topology_start_unknown" } }));
    intercept = () => startUnknown();
    const every = await retried([]);
    let tries = 0;
    intercept = () => {
      tries += 1;
      return tries === 1 ? { kind: "drop" } : startUnknown();
    };
    const afterLost = await retried([]);

    expect(every).toMatchObject({ kind: "fault", status: 503, storedNothing: true });
    expect(afterLost).toEqual({
      kind: "fault",
      status: 503,
      reason:
        "the server answered 503 topology_start_unknown, which the server gives while it cannot tell whether you may start a topology",
    });
    expect(tries).toBe(3);
  });

  it("keeps each passing code's own sentence when it drops the word that nothing was stored", async () => {
    let tries = 0;
    intercept = () => {
      tries += 1;
      return tries === 1
        ? { kind: "drop" }
        : answerWith(503, JSON.stringify({ error: { code: "limit_raise_unknown" } }));
    };

    expect(await retried([])).toEqual({
      kind: "fault",
      status: 503,
      reason:
        "the server answered 503 limit_raise_unknown, which the server gives while it cannot tell whether this workspace may raise a limit on sending above its default, as the file does; a file that raises none goes on meanwhile",
    });
  });

  it("drops the fault's word that nothing was stored when a later try's answer was lost", async () => {
    let tries = 0;
    intercept = () => {
      tries += 1;
      return tries === 2
        ? { kind: "drop" }
        : answerWith(503, JSON.stringify({ error: { code: "topology_start_unknown" } }));
    };

    const result = await retried([]);

    expect(result).toMatchObject({ kind: "fault", status: 503 });
    expect(Object.hasOwn(result, "storedNothing")).toBe(false);
    expect(result.kind === "fault" && result.reason).not.toContain("stored nothing");
    expect(tries).toBe(3);
  });

  it("calls again after the host's 503 host_unavailable, as after any fault of 500 or more", async () => {
    intercept = (_seen, count) =>
      count < 3
        ? answerWith(503, JSON.stringify({ error: { code: "host_unavailable" } }))
        : answerWith(200, JSON.stringify({ result: { topology: "build", version: 1, positions: [] } }));
    const waits: number[] = [];

    const result = await retried(waits);

    expect(result.kind).toBe("ok");
    expect(waits).toEqual(RETRY_WAITS);
    expect(server.seen).toHaveLength(3);
  });

  it("stops at the first answer after a failure", async () => {
    intercept = (_seen, count) =>
      count === 1
        ? { kind: "drop" }
        : answerWith(200, JSON.stringify({ result: { topology: "build", version: 1, positions: [] } }));
    const waits: number[] = [];

    expect((await retried(waits)).kind).toBe("ok");
    expect([waits, server.seen.length]).toEqual([[1_000], 2]);
  });

  it("never calls again after a refusal, a stop or a fault under 500, which asking again would not change", async () => {
    for (const [status, body] of [
      [401, JSON.stringify({ error: { code: "caller_unidentified" } })],
      [401, JSON.stringify({ error: { code: "session_replaced", stop: true } })],
      [404, "<html>Not found</html>"],
      [499, JSON.stringify({ message: "no error" })],
      [200, JSON.stringify({ result: { topology: "build" } })],
    ] as const) {
      intercept = () => answerWith(status, body);
      const waits: number[] = [];
      const before = server.seen.length;

      await retried(waits);

      expect([waits, server.seen.length - before]).toEqual([[], 1]);
    }
  });
});
