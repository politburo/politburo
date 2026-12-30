import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { drainingWorker } from "../../test-support/http/draining-session.ts";
import {
  DOCUMENT,
  type HttpWorld,
  httpWorld,
  ORIGIN,
  type RouteModules,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { commandId } from "../event/event.ts";
import type { JsonObject } from "../json/json.ts";
import type { Result } from "../result/result.ts";
import { type DrainingSessionCall, storedCommandId } from "./http-caller.ts";

// Given a route of the test's own that answers with the caller its rule
// worked out, when a request with or without credentials, then the caller or
// the refusal.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

type Rule = "PERSON" | "SESSION" | "PERSON_OR_SESSION" | "RECEIVER" | "CREDENTIAL_IN_BODY";

/**
 * A table with one route, `whoami`, taking callers by `rule` and answering
 * with the caller, classed for a draining session as `drainingSession`, or as
 * its rule's routes are when absent: reading no token for the credential in
 * the body, and allowed for the others.
 */
function whoami(rule: Rule, drainingSession?: DrainingSessionCall) {
  return ({ route, caller, result }: RouteModules) => ({
    routes: {
      whoami: route.route({
        caller: caller[rule],
        input: z.strictObject({}),
        run: (_host, call): Promise<Result<JsonObject, never>> =>
          Promise.resolve(result.ok({ caller: call.caller ?? { kind: "nobody" } })),
        answer: (value) => value,
      }),
    },
    drainingSession: {
      whoami: drainingSession ?? (rule === "CREDENTIAL_IN_BODY" ? "reads_no_token" : "allowed"),
    },
  });
}

function ask(call: {
  readonly rule: Rule;
  readonly authorization?: string;
  readonly drainingSession?: DrainingSessionCall;
}) {
  const { rule, authorization, drainingSession } = call;
  return world.serveRoutes(
    whoami(rule, drainingSession),
    () =>
      new Request(`${ORIGIN}/v1/whoami`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization === undefined ? {} : { authorization }),
        },
        body: "{}",
      }),
  );
}

/** Applies `build`, issues a code for its lead and reports in with it, giving the session token. */
async function sessionToken(): Promise<string> {
  const person = { person: "ada-credential" };
  const applied = resultOf(
    await world.post(
      "apply_topology",
      { commandId: "a", topology: "build", baseVersion: 0, document: DOCUMENT },
      person,
    ),
  );
  const lead = z.object({ positions: z.tuple([z.object({ id: z.string() })]) }).parse(applied).positions[0].id;
  const issued = resultOf(
    await world.post("issue_enrolment_code", { commandId: "i", topology: "build", position: lead }, person),
  );
  const code = z.object({ code: z.string() }).parse(issued).code;
  const reported = resultOf(await world.post("report_in", { commandId: "r", code }));
  return z.object({ token: z.string() }).parse(reported).token;
}

describe("a route that takes a person", () => {
  it("is given the person the host's identity names", async () => {
    expect(await ask({ rule: "PERSON", authorization: "Person ada-credential" })).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "person", id: "ada" } } },
    });
  });

  it("refuses a request the identity names nobody for", async () => {
    expect(await ask({ rule: "PERSON" })).toMatchObject({
      status: 401,
      body: { error: { code: "caller_unidentified" } },
    });
  });

  it("refuses a session as caller_not_allowed", async () => {
    const token = await sessionToken();

    expect(await ask({ rule: "PERSON", authorization: `Bearer ${token}` })).toMatchObject({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it("treats a person's id that breaks the identity contract as a fault in the host", async () => {
    world.host.identity.signIn("broken-credential", "");

    await expect(ask({ rule: "PERSON", authorization: "Person broken-credential" })).rejects.toThrow(/not one/);
  });

  it("refuses an unknown verification method from the host", async () => {
    world.host.identity.signIn("broken-credential", "person-1", JSON.parse('"other"'));
    await expect(ask({ rule: "PERSON", authorization: "Person broken-credential" })).rejects.toThrow(
      /unknown verification method/,
    );
  });

  it("passes on the standing the identity gave, field by field", async () => {
    world.host.identity.signIn("ada-credential", "ada");
    world.host.identity.standing("ada-credential", {
      startsTopology: "unknown",
      makesWorkspaces: "yes",
      raisesLimits: "yes",
    });

    expect((await ask({ rule: "PERSON", authorization: "Person ada-credential" })).body).toEqual({
      result: {
        caller: {
          kind: "person",
          id: "ada",
          standing: { startsTopology: "unknown", makesWorkspaces: "yes", raisesLimits: "yes" },
        },
      },
    });
  });

  it.each([
    ["a start the contract does not name", { startsTopology: "maybe", makesWorkspaces: "no", raisesLimits: "yes" }],
    ["a making the contract does not name", { startsTopology: "yes", makesWorkspaces: "unknown" }],
    // `Object.hasOwn` reads a key as text, so a list of one named value would pass a lookup alone.
    ["a start given as a list", { startsTopology: ["yes"], makesWorkspaces: "no", raisesLimits: "yes" }],
    ["a making given as a list", { startsTopology: "yes", makesWorkspaces: ["yes"] }],
    ["a raising the contract does not name", { startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "maybe" }],
    ["a raising given as a list", { startsTopology: "yes", makesWorkspaces: "no", raisesLimits: ["yes"] }],
    ["no raising", { startsTopology: "yes", makesWorkspaces: "no" }],
  ])("treats a standing with %s as a fault in the host", async (_name, standing) => {
    world.host.identity.signIn("broken-credential", "ada");
    // The contract's type refuses these values, so they come through JSON as a host's answer would.
    world.host.identity.standing("broken-credential", JSON.parse(JSON.stringify(standing)));

    await expect(ask({ rule: "PERSON", authorization: "Person broken-credential" })).rejects.toThrow(
      /standing the contract does not name/,
    );
  });
});

describe("a person who holds no role here (#420 part 3c)", () => {
  const NEITHER = { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "yes" } as const;
  const BEA = "Person bea-credential";

  beforeEach(() => {
    world.host.identity.signIn("bea-credential", "bea");
    world.host.identity.standing("bea-credential", NEITHER);
  });

  function applyAs(person: string, topology: string, commandId: string) {
    return world.post(
      "apply_topology",
      { commandId, topology, baseVersion: 0, document: { ...DOCUMENT, topology } },
      { person },
    );
  }

  function bind(person: string, commandId: string, topology = "build") {
    return world.post("bind_role", { commandId, topology, person, role: "owner" }, { person: "ada-credential" });
  }

  it.each(["PERSON", "PERSON_OR_SESSION", "RECEIVER", "SESSION"] as const)(
    "is answered route_unknown on a route by the %s rule, as a workspace nobody opened answers",
    async (rule) => {
      await applyAs("ada-credential", "build", "a");

      expect(await ask({ rule, authorization: BEA })).toMatchObject({
        status: 404,
        body: { error: { code: "route_unknown" } },
      });
    },
  );

  it("is answered route_unknown in a workspace where no topology was applied, and nothing is written", async () => {
    const answer = await world.post("list_positions", { topology: "build", after: 0 }, { person: "bea-credential" });

    expect(answer).toMatchObject({ status: 404, body: { error: { code: "route_unknown" } } });
    expect(await world.log()).toEqual([]);
  });

  it("is answered alike whether a topology was applied or not", async () => {
    const before = await world.post("list_positions", { topology: "build", after: 0 }, { person: "bea-credential" });
    await applyAs("ada-credential", "build", "a");
    const after = await world.post("list_positions", { topology: "build", after: 0 }, { person: "bea-credential" });

    expect({ status: after.status, body: after.body }).toEqual({ status: before.status, body: before.body });
  });

  it("is served once bound to a role, and answered route_unknown again once unbound", async () => {
    await applyAs("ada-credential", "build", "a");
    expect(resultOf(await bind("bea", "bind"))).toBeDefined();

    expect(await ask({ rule: "PERSON", authorization: BEA })).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "person", id: "bea", standing: NEITHER } } },
    });

    resultOf(
      await world.post(
        "unbind_role",
        { commandId: "unbind", topology: "build", person: "bea", role: "owner" },
        { person: "ada-credential" },
      ),
    );
    expect(await ask({ rule: "PERSON", authorization: BEA })).toMatchObject({
      status: 404,
      body: { error: { code: "route_unknown" } },
    });
  });

  it("is served when the role is held in any topology of the workspace, not only the first", async () => {
    await applyAs("ada-credential", "build", "a");
    await applyAs("ada-credential", "other", "b");
    resultOf(await bind("bea", "bind", "other"));

    expect(await ask({ rule: "PERSON", authorization: BEA })).toMatchObject({ status: 200 });
  });

  it("is not answered as holding a role another person holds", async () => {
    await applyAs("ada-credential", "build", "a");

    expect((await ask({ rule: "PERSON", authorization: "Person ada-credential" })).status).toBe(200);
    expect((await ask({ rule: "PERSON", authorization: BEA })).status).toBe(404);
  });

  it.each([
    ["may make workspaces", { startsTopology: "no", makesWorkspaces: "yes", raisesLimits: "yes" }],
    ["may start a topology here", { startsTopology: "yes", makesWorkspaces: "no", raisesLimits: "yes" }],
    ["the host cannot yet tell of", { startsTopology: "unknown", makesWorkspaces: "no", raisesLimits: "yes" }],
  ] as const)("is served, holding no role, when the host says they %s", async (_name, standing) => {
    world.host.identity.standing("bea-credential", standing);

    expect(await ask({ rule: "PERSON", authorization: BEA })).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "person", id: "bea", standing } } },
    });
  });

  it("is served, holding no role, by a host that gives no standing", async () => {
    world.host.identity.signIn("cy-credential", "cy");

    expect((await ask({ rule: "PERSON", authorization: "Person cy-credential" })).status).toBe(200);
  });
});

describe("a route that takes a session", () => {
  it("is given the position and generation the token proves, without asking identity", async () => {
    const token = await sessionToken();
    const asked = world.host.identity.asked;

    expect(await ask({ rule: "SESSION", authorization: `Bearer ${token}` })).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "position", position: "id-1", generation: 1 } } },
    });
    expect(world.host.identity.asked).toBe(asked);
  });

  it("refuses a person as caller_not_allowed", async () => {
    expect(await ask({ rule: "SESSION", authorization: "Person ada-credential" })).toMatchObject({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it("refuses a request with no credential as caller_unidentified", async () => {
    expect(await ask({ rule: "SESSION" })).toMatchObject({
      status: 401,
      body: { error: { code: "caller_unidentified" } },
    });
  });

  it("refuses a token that does not check", async () => {
    const token = await sessionToken();

    expect(await ask({ rule: "SESSION", authorization: `Bearer ${token.slice(0, -1)}0` })).toMatchObject({
      status: 401,
      body: { error: { code: "session_token_invalid" } },
    });
  });
});

describe("a route that takes a person or a session", () => {
  it("is given either", async () => {
    const token = await sessionToken();

    expect(await ask({ rule: "PERSON_OR_SESSION", authorization: "Person ada-credential" })).toMatchObject({
      body: { result: { caller: { kind: "person", id: "ada" } } },
    });
    expect(await ask({ rule: "PERSON_OR_SESSION", authorization: `Bearer ${token}` })).toMatchObject({
      body: { result: { caller: { kind: "position", position: "id-1" } } },
    });
    expect(await ask({ rule: "PERSON_OR_SESSION" })).toMatchObject({ status: 401 });
  });
});

describe("a route whose credential is in its body", () => {
  it("reads no header and asks no identity", async () => {
    expect(await ask({ rule: "CREDENTIAL_IN_BODY", authorization: "Bearer anything" })).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "nobody" } } },
    });
    expect(world.host.identity.asked).toBe(0);
  });
});

describe("a route a draining session's token reaches", () => {
  // The worker's session drains, the lead's holds its position; only the
  // route's class tells the rule whether to serve a draining session.
  let sessions: Awaited<ReturnType<typeof drainingWorker>>;
  beforeEach(async () => {
    sessions = await drainingWorker(world);
  });

  it.each(["SESSION", "PERSON_OR_SESSION", "RECEIVER"] as const)(
    "under %s, refuses the draining session as position_draining where refused, and serves it where allowed",
    async (rule) => {
      const bearer = `Bearer ${sessions.worker.token}`;

      expect(await ask({ rule, authorization: bearer, drainingSession: "refused" })).toMatchObject({
        status: 409,
        body: { error: { code: "position_draining" } },
      });
      expect(await ask({ rule, authorization: bearer, drainingSession: "allowed" })).toMatchObject({
        status: 200,
        body: { result: { caller: { kind: "position", position: sessions.worker.position } } },
      });
    },
  );

  it("refuses the draining session as position_draining on a person's route, which refuses a bound one as caller_not_allowed", async () => {
    expect(
      await ask({ rule: "PERSON", authorization: `Bearer ${sessions.worker.token}`, drainingSession: "refused" }),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "position_draining" } },
    });
    expect(
      await ask({ rule: "PERSON", authorization: `Bearer ${sessions.lead.token}`, drainingSession: "refused" }),
    ).toMatchObject({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it("refuses the draining session's listener as position_draining where refused, and serves it where allowed", async () => {
    const bearer = `Bearer ${sessions.worker.mailboxToken}`;

    expect(await ask({ rule: "RECEIVER", authorization: bearer, drainingSession: "refused" })).toMatchObject({
      status: 409,
      body: { error: { code: "position_draining" } },
    });
    expect(await ask({ rule: "RECEIVER", authorization: bearer, drainingSession: "allowed" })).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "mailbox_token", position: sessions.worker.position } } },
    });
  });

  it("serves a session that holds its position on a route that refuses a draining one", async () => {
    for (const rule of ["SESSION", "PERSON_OR_SESSION", "RECEIVER"] as const) {
      expect(
        await ask({ rule, authorization: `Bearer ${sessions.lead.token}`, drainingSession: "refused" }),
      ).toMatchObject({
        status: 200,
        body: { result: { caller: { kind: "position", position: sessions.lead.position } } },
      });
    }
    expect(
      await ask({
        rule: "RECEIVER",
        authorization: `Bearer ${sessions.lead.mailboxToken}`,
        drainingSession: "refused",
      }),
    ).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "mailbox_token", position: sessions.lead.position } } },
    });
  });

  it("serves a person on a route that refuses a draining session", async () => {
    expect(
      await ask({ rule: "PERSON_OR_SESSION", authorization: "Person ada-credential", drainingSession: "refused" }),
    ).toMatchObject({
      status: 200,
      body: { result: { caller: { kind: "person", id: "ada" } } },
    });
  });

  it("throws for a route classed as reading no token whose rule read one, as a bug in the table", async () => {
    await expect(
      ask({ rule: "SESSION", authorization: `Bearer ${sessions.lead.token}`, drainingSession: "reads_no_token" }),
    ).rejects.toThrow(/reading no token/);
  });

  it("throws for a route whose credential is in its body but is classed as reading a token", async () => {
    await expect(ask({ rule: "CREDENTIAL_IN_BODY", drainingSession: "allowed" })).rejects.toThrow(/classed allowed/);
  });
});

describe("the command id stored for an id a client gave", () => {
  const given = (id: string) => {
    const made = commandId(id);
    if (!made.ok) throw new Error(made.error.code);
    return made.value;
  };
  const ada = { kind: "person", id: "ada" } as const;

  it("is 64 lowercase hex digits, the same for the same operation, owner and id", async () => {
    const first = await storedCommandId({ operation: "apply_topology", owner: ada, given: given("c1") });

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await storedCommandId({ operation: "apply_topology", owner: ada, given: given("c1") })).toBe(first);
  });

  it("differs when any one of the four differs", async () => {
    const ids = await Promise.all([
      storedCommandId({ operation: "apply_topology", owner: ada, given: given("c1") }),
      storedCommandId({ operation: "report_in", owner: ada, given: given("c1") }),
      storedCommandId({ operation: "apply_topology", owner: { kind: "position", id: "ada" }, given: given("c1") }),
      storedCommandId({ operation: "apply_topology", owner: { kind: "person", id: "bea" }, given: given("c1") }),
      storedCommandId({ operation: "apply_topology", owner: ada, given: given("c2") }),
    ]);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("differs for a session from its position, and for each thing a command is about", async () => {
    const ids = await Promise.all([
      storedCommandId({ operation: "ack_receipt", owner: { kind: "position", id: "p.1" }, given: given("c1") }),
      storedCommandId({ operation: "ack_receipt", owner: { kind: "session", id: "p.1" }, given: given("c1") }),
      storedCommandId({ operation: "ack_receipt", owner: { kind: "session", id: "p.2" }, given: given("c1") }),
      storedCommandId({
        operation: "ack_receipt",
        owner: { kind: "session", id: "p.1" },
        given: given("c1"),
        about: ["d1"],
      }),
      storedCommandId({
        operation: "ack_receipt",
        owner: { kind: "session", id: "p.1" },
        given: given("c1"),
        about: ["d2"],
      }),
      storedCommandId({
        operation: "ack_receipt",
        owner: { kind: "session", id: "p.1" },
        given: given("c1"),
        about: ["d1", "finished"],
      }),
    ]);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("puts each part a command is about after the id given, a colon after each", async () => {
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ack_processing:session:c1:d1:finished:p.1")),
    );
    const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");

    expect(
      await storedCommandId({
        operation: "ack_processing",
        owner: { kind: "session", id: "p.1" },
        given: given("c1"),
        about: ["d1", "finished"],
      }),
    ).toBe(expected);
  });

  it("throws on a part that holds a colon, which would make two calls' texts one", async () => {
    await expect(
      storedCommandId({ operation: "ack_receipt", owner: ada, given: given("c1"), about: ["d:1"] }),
    ).rejects.toThrow("holds a colon");
  });

  it("is SHA-256 over the operation, the owner's kind, the id given and the owner's id, a colon after each of the first three", async () => {
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode("apply_topology:person:c1:x:ada")),
    );
    const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");

    expect(
      await storedCommandId({
        operation: "apply_topology",
        owner: { kind: "person", id: "x:ada" },
        given: given("c1"),
      }),
    ).toBe(expected);
  });
});
