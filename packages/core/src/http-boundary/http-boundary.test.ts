import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  type Answer,
  DOCUMENT,
  type HttpWorld,
  httpWorld,
  ORIGIN,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import {
  appliedTopologyAnswer,
  ENROLMENT_CODE_TEXT_MAX,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";
import { REQUEST_BODY_MAX_BYTES, REQUEST_DEPTH_MAX } from "../http-route/http-route.ts";
import { parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { RoleInvite } from "../role-invite/role-invite.ts";
import { redeemRoleInvite, redemption } from "../role-invite/role-invite-handlers.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { positionName, topologyName } from "../topology-document/topology-names.ts";
import { REFUSALS, type RefusalCode } from "./http-boundary.ts";

// Given a workspace and the people signed in to its host, when a request
// over HTTP, then the answer, the log and the stored outcomes.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;

function apply(options: { readonly person?: string; readonly authorization?: string } = ADA, body: object = {}) {
  return world.post(
    "apply_topology",
    { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT, ...body },
    options,
  );
}

function issue(options: { readonly person?: string } = ADA, body: object = {}) {
  return world.post(
    "issue_enrolment_code",
    { commandId: "issue", topology: "build", position: appliedLead, ...body },
    { ...options, now: 20_000 },
  );
}

function reportIn(code: string, commandId = "report", milliseconds = 30_000) {
  return world.post("report_in", { commandId, code }, { now: milliseconds });
}

/** The lead's position id, as an apply that is a test's first request gives it. */
const appliedLead = "id-1";

function refusal(answer: Answer): { readonly status: number; readonly error: unknown } {
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("error" in body)) {
    throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return { status: answer.status, error: body.error };
}

async function codeFor(commandId = "issue"): Promise<string> {
  return issuedEnrolmentCodeAnswer.parse(resultOf(await issue(ADA, { commandId }))).code;
}

describe("standing invites in request text", () => {
  const invite = `pbsi_A_1-.${"aB09".repeat(16)}`;
  const send = {
    commandId: "send",
    topology: "build",
    to: { kind: "position", position: appliedLead },
    kind: "direct",
    body: "hello",
  };

  it.each(["body", "reference", "subject"])("refuses the whole shape anywhere in a message's %s", async (field) => {
    await apply();
    const before = await world.outcomeIds();
    const answer = await world.post("send", { ...send, [field]: `https://example.org/x${invite}a/end` }, ADA);
    expect(refusal(answer)).toEqual({ status: 400, error: { code: "standing_invite_in_text", field } });
    expect(await world.outcomeIds()).toEqual(before);
    expect(JSON.stringify(await world.everyValue())).not.toContain(invite);
  });

  it("allows the mark and a short code but refuses 64 hex digits, even after JSON decoding", async () => {
    await apply();
    const short = `pbsi_a.${"0".repeat(63)}`;
    const body = `pbsi_ ${short} pbsi_.${"a".repeat(64)} pbsi__a.${"b".repeat(64)} pbsi_${"a".repeat(65)}.${"c".repeat(64)}`;
    expect((await world.post("send", { ...send, body }, ADA)).status).toBe(200);
    for (const id of ["a", "z".repeat(64)]) {
      const text = JSON.stringify({ ...send, commandId: "another", body: `pbsi_${id}.${"0".repeat(64)}` }).replace(
        "pbsi_",
        "pbsi\\u005f",
      );
      expect(refusal(await world.post("send", {}, { ...ADA, text }))).toEqual({
        status: 400,
        error: { code: "standing_invite_in_text", field: "body" },
      });
    }
  });

  it.each(["apply_topology", "plan_topology"])(
    "checks nested values and keys of %s without returning a path",
    async (operation) => {
      await apply();
      for (const teams of [{ [invite]: {} }, { team: [{ name: invite }] }]) {
        const body = {
          topology: "build",
          document: { ...DOCUMENT, teams },
          ...(operation === "apply_topology" ? { commandId: "again", baseVersion: 1 } : {}),
        };
        expect(refusal(await world.post(operation, body, ADA))).toEqual({
          status: 400,
          error: { code: "standing_invite_in_text", field: "document" },
        });
      }
      expect(await world.outcomeIds()).toHaveLength(1);
      expect(JSON.stringify(await world.everyValue())).not.toContain(invite);
    },
  );

  it.each(["bind_role", "unbind_role"])(
    "refuses the person's text before %s can store a refusal",
    async (operation) => {
      await apply();
      const body = { commandId: "binding", topology: "build", person: invite, role: "owner" };
      expect(refusal(await world.post(operation, body, ADA))).toEqual({
        status: 400,
        error: { code: "standing_invite_in_text", field: "person" },
      });
      expect(await world.outcomeIds()).toHaveLength(1);
    },
  );

  it("hides the workspace from a stranger even when the body or link holds an invite", async () => {
    await apply();
    world.host.identity.standing(BEA.person, { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "no" });
    const hidden = { status: 404, error: { code: "route_unknown" } };
    expect(refusal(await world.post("send", { ...send, body: invite }, BEA))).toEqual(hidden);
    const headers = { "politburo-session-link": invite };
    expect(refusal(await world.post("send", send, { ...BEA, headers }))).toEqual(hidden);
  });

  it("exempts only a string code on report-in", async () => {
    await apply();
    const refused = { status: 400, error: { code: "standing_invite_in_text", field: "code" } };
    expect(refusal(await world.post("report_in", { commandId: "report", code: { text: invite } }))).toEqual(refused);
    expect(refusal(await world.post("send", { ...send, code: invite }, ADA))).toEqual(refused);
  });

  it("never echoes an unknown field name in a refusal", async () => {
    await apply();
    for (const extra of [{ [invite]: "text" }, { expiresAt: invite }]) {
      expect(refusal(await world.post("send", { ...send, ...extra }, ADA))).toEqual({
        status: 400,
        error: { code: "standing_invite_in_text", field: "request" },
      });
    }
  });

  it("leaves report-in's code to the credential check", async () => {
    expect(refusal(await reportIn(invite)).error).toEqual({ code: "enrolment_code_invalid" });
  });

  it("refuses even malformed session links and keeps no invite on report-in, heartbeat or mailbox contact", async () => {
    await apply();
    const code = await codeFor();
    const headers = { "politburo-session-link": `https://example.org/${invite}` };
    const refused = { status: 400, error: { code: "standing_invite_in_text", field: "politburo-session-link" } };
    expect(refusal(await world.post("report_in", { code, commandId: "report" }, { headers }))).toEqual(refused);
    const { token, mailboxToken } = reportedInAnswer.parse(resultOf(await reportIn(code)));
    for (const link of [invite, `https://example.org/${invite}`]) {
      const options = { headers: { "politburo-session-link": link }, now: 120_000 };
      expect(refusal(await world.post("heartbeat", {}, { ...options, authorization: `Bearer ${token}` }))).toEqual(
        refused,
      );
      expect(
        refusal(
          await world.post(
            "receive",
            { after: 0, wait: 0 },
            { ...options, authorization: `Bearer ${mailboxToken.text}` },
          ),
        ),
      ).toEqual(refused);
    }
    expect(JSON.stringify(await world.everyValue())).not.toContain(invite);
  });
});

describe("an owner applies a topology, issues a code, and a session reports in with it", () => {
  it("answers each with what the operation returns, the tokens as text", async () => {
    const applied = await apply();
    expect(applied.status).toBe(200);
    expect(applied.headers.get("content-type")).toBe("application/json");
    expect(appliedTopologyAnswer.parse(resultOf(applied))).toEqual({
      topology: "build",
      version: 1,
      positions: [{ key: "payments/lead", id: appliedLead }],
    });

    const issued = issuedEnrolmentCodeAnswer.parse(resultOf(await issue()));
    expect(issued).toEqual({
      id: "id-2",
      position: appliedLead,
      expiresAt: 20_000 + 3_600_000,
      code: expect.stringMatching(/^id-2\.[0-9a-f]{64}$/),
    });

    const reported = reportedInAnswer.parse(resultOf(await reportIn(issued.code)));
    expect(reported).toMatchObject({
      position: appliedLead,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
      token: expect.stringMatching(new RegExp(`^${appliedLead}\\.1\\.[0-9a-f]{64}$`)),
      mailboxToken: {
        text: expect.stringMatching(new RegExp(`^${appliedLead}\\.1\\.\\d+\\.[0-9a-f]{64}$`)),
        validUntil: 30_000 + 3_600_000,
      },
      mail: { notices: [], next: expect.any(Number), more: false },
    });
    expect(reported.charters.map(({ topology, version, team, role }) => ({ topology, version, team, role }))).toEqual([
      { topology: "build", version: 1, team: "payments", role: "lead" },
    ]);
  });

  it("gives a session token that the boundary checks: the session is not a person", async () => {
    await apply();
    const { token } = reportedInAnswer.parse(resultOf(await reportIn(await codeFor())));

    expect(refusal(await apply({ authorization: `Bearer ${token}` }, { commandId: "again" }))).toEqual({
      status: 403,
      error: { code: "caller_not_allowed" },
    });
  });

  it("tells a session whose position a later report-in bound again to stop", async () => {
    await apply();
    const { token } = reportedInAnswer.parse(resultOf(await reportIn(await codeFor("first"), "first")));
    resultOf(await reportIn(await codeFor("second"), "second"));

    expect(refusal(await apply({ authorization: `Bearer ${token}` }, { commandId: "again" }))).toEqual({
      status: 401,
      error: { code: "session_replaced", stop: true },
    });
  });

  it("stores no part of the code, the session token or the mailbox token in any table", async () => {
    await apply();
    const code = await codeFor();
    const reported = reportedInAnswer.parse(resultOf(await reportIn(code)));
    // Contacts under each token, so the table of when a session was last heard from is written too.
    // Each comes a minute or more after the last, so each moves the time kept.
    resultOf(await world.post("heartbeat", {}, { authorization: `Bearer ${reported.token}`, now: 90_000 }));
    resultOf(
      await world.post(
        "receive",
        { topology: "build", after: 0 },
        { authorization: `Bearer ${reported.mailboxToken.text}`, now: 150_000 },
      ),
    );

    const values = await world.everyValue();
    // The search can find what it looks for: the code's id is stored, in the log.
    expect(values.some((value) => typeof value === "string" && value.includes(code.slice(0, code.indexOf("."))))).toBe(
      true,
    );
    // And it reads the contacts' table: the last contact's time is stored.
    expect(values).toContain(150_000);
    for (const text of [code, reported.token, reported.mailboxToken.text]) {
      const mac = text.slice(text.lastIndexOf(".") + 1);
      for (const part of [text, mac, mac.slice(0, 16), mac.slice(-16)]) {
        expect(values.filter((value) => typeof value === "string" && value.includes(part))).toEqual([]);
      }
    }
  });
});

describe("routes", () => {
  it.each([
    "/v1/unknown",
    "/v1/constructor",
    "/v1/__proto__",
    "/v1/toString",
    "/v1/apply_topology/",
    "/v1/Apply_topology",
    "/apply_topology",
    "/v2/apply_topology",
  ])("refuses %s as route_unknown, and stores nothing", async (path) => {
    const answer = await world.send(
      () =>
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: { authorization: "Person ada-credential", "content-type": "application/json" },
          body: JSON.stringify({ commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT }),
        }),
    );

    expect(refusal(answer)).toEqual({ status: 404, error: { code: "route_unknown" } });
    expect(await world.log()).toEqual([]);
  });

  it("reads the path alone, not the query", async () => {
    const answer = await world.send(
      () =>
        new Request(`${ORIGIN}/v1/apply_topology?unused=1`, {
          method: "POST",
          headers: { authorization: "Person ada-credential", "content-type": "application/json" },
          body: JSON.stringify({ commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT }),
        }),
    );

    expect(answer.status).toBe(200);
  });

  it.each(["GET", "PUT", "DELETE"])("refuses %s on an operation's route as method_not_allowed", async (method) => {
    const answer = await world.post("apply_topology", {}, { ...ADA, method });

    expect(refusal(answer)).toEqual({ status: 405, error: { code: "method_not_allowed" } });
    expect(answer.headers.get("allow")).toBe("POST");
    expect(world.host.identity.asked).toBe(0);
  });

  it("refuses an unknown route before its method and its content type", async () => {
    const answer = await world.send(() => new Request(`${ORIGIN}/v1/unknown`, { method: "POST", body: "x" }));

    expect(refusal(answer).error).toEqual({ code: "route_unknown" });
  });

  it("refuses a wrong method before the content type", async () => {
    const answer = await world.send(() => new Request(`${ORIGIN}/v1/apply_topology`, { method: "GET" }));

    expect(refusal(answer)).toEqual({ status: 405, error: { code: "method_not_allowed" } });
  });

  it("refuses an unknown route before its method", async () => {
    expect(refusal(await world.post("unknown", {}, { method: "GET" })).error).toEqual({ code: "route_unknown" });
  });
});

describe("the declared content type", () => {
  function sendAs(contentType: string | undefined): Promise<Answer> {
    return world.send(
      () =>
        new Request(`${ORIGIN}/v1/apply_topology`, {
          method: "POST",
          headers: {
            authorization: "Person ada-credential",
            ...(contentType === undefined ? {} : { "content-type": contentType }),
          },
          body: JSON.stringify({ commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT }),
        }),
    );
  }

  it.each(["application/json", "application/json; charset=utf-8", "Application/JSON"])("accepts %s", async (type) => {
    expect((await sendAs(type)).status).toBe(200);
  });

  it.each([
    "text/plain",
    "text/plain;charset=UTF-8",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "application/jsonx",
    undefined,
  ])("refuses %s before asking who is calling, and stores nothing", async (type) => {
    expect(refusal(await sendAs(type))).toEqual({ status: 415, error: { code: "request_content_type_unsupported" } });
    expect(world.host.identity.asked).toBe(0);
    expect(await world.log()).toEqual([]);
  });
});

describe("bodies", () => {
  function sendBody(body: string | Uint8Array<ArrayBuffer> | null, operation = "apply_topology"): Promise<Answer> {
    return world.send(
      () =>
        new Request(`${ORIGIN}/v1/${operation}`, {
          method: "POST",
          headers: { authorization: "Person ada-credential", "content-type": "application/json" },
          body,
        }),
    );
  }

  it.each([
    ["text that is not JSON", "{commandId: apply}"],
    ["no body", null],
    ["an empty body", ""],
    ["bytes that are not UTF-8", new Uint8Array([0x7b, 0xff, 0x7d])],
  ])("refuses %s as request_body_not_json, and stores nothing", async (_name, body) => {
    expect(refusal(await sendBody(body))).toEqual({ status: 400, error: { code: "request_body_not_json" } });
    expect(await world.log()).toEqual([]);
    expect(await world.outcomeIds()).toEqual([]);
  });

  it.each([
    ["a field of the wrong type", { baseVersion: "0" }, ["baseVersion"]],
    ["a negative base version", { baseVersion: -1 }, ["baseVersion"]],
    ["an unknown field", { extra: true }, ["extra"]],
    ["a topology name that is not a name", { topology: "build/api" }, ["topology"]],
    ["a command id one past the id bound", { commandId: "c".repeat(65) }, ["commandId"]],
  ])("refuses %s as request_invalid, saying where", async (_name, change, path) => {
    const answer = await apply(ADA, change);

    expect(refusal(answer)).toEqual({ status: 400, error: { code: "request_invalid", path } });
    expect(await world.log()).toEqual([]);
  });

  it("accepts a command id at the id bound", async () => {
    expect((await apply(ADA, { commandId: "c".repeat(64) })).status).toBe(200);
  });

  it("refuses a missing document, saying where", async () => {
    const answer = await world.post("apply_topology", { commandId: "apply", topology: "build", baseVersion: 0 }, ADA);

    expect(refusal(answer).error).toEqual({ code: "request_invalid", path: ["document"] });
  });

  it("refuses a body that is not an object, saying it is the whole", async () => {
    expect(refusal(await sendBody("[]")).error).toEqual({ code: "request_invalid", path: [] });
  });

  it("refuses an own __proto__ key as an unknown field", async () => {
    const body = `{"commandId":"apply","topology":"build","baseVersion":0,"document":{},"__proto__":{}}`;

    expect(refusal(await sendBody(body)).error).toEqual({ code: "request_invalid", path: ["__proto__"] });
  });

  /** An apply's body, padded with JSON whitespace to exactly `bytes` bytes. */
  function applyOf(bytes: number): string {
    const json = JSON.stringify({ commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT });
    return json + " ".repeat(bytes - json.length);
  }

  it("reads and parses a body of exactly 1 MiB", async () => {
    expect(REQUEST_BODY_MAX_BYTES).toBe(1_048_576);

    const answer = await sendBody(applyOf(REQUEST_BODY_MAX_BYTES));

    expect(answer.status).toBe(200);
  });

  it("refuses a body one byte past 1 MiB without parsing it, and stores nothing", async () => {
    // Parsed, this body would apply the topology.
    expect(refusal(await sendBody(applyOf(REQUEST_BODY_MAX_BYTES + 1)))).toEqual({
      status: 413,
      error: { code: "request_body_too_large" },
    });
    expect(await world.log()).toEqual([]);
    expect(await world.outcomeIds()).toEqual([]);
  });

  it("stops reading at the bound, whatever the body would go on to give", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    let cancelled = false;
    const answer = await world.send(
      () =>
        new Request(`${ORIGIN}/v1/apply_topology`, {
          method: "POST",
          headers: {
            authorization: "Person ada-credential",
            "content-type": "application/json",
            "content-length": "2",
          },
          duplex: "half",
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += chunk.byteLength;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
        }),
    );

    expect(refusal(answer).error).toEqual({ code: "request_body_too_large" });
    expect(cancelled).toBe(true);
    // The stream may run a pull or two ahead of the reader, never far past the bound.
    expect(pulled).toBeLessThanOrEqual(REQUEST_BODY_MAX_BYTES + 3 * chunk.byteLength);
  });

  /** An apply whose document is arrays nested so the whole body is `depth` deep. */
  function nested(depth: number): string {
    const inner = depth - 1;
    return `{"commandId":"apply","topology":"build","baseVersion":0,"document":${"[".repeat(inner)}${"]".repeat(inner)}}`;
  }

  it("parses a body nested to the depth bound, and passes it to the operation", async () => {
    expect(REQUEST_DEPTH_MAX).toBe(64);

    const answer = await sendBody(nested(REQUEST_DEPTH_MAX));

    expect(refusal(answer)).toMatchObject({ status: 422, error: { code: "topology_invalid" } });
  });

  it("refuses a body nested one past the depth bound before parsing it", async () => {
    expect(refusal(await sendBody(nested(REQUEST_DEPTH_MAX + 1)))).toEqual({
      status: 413,
      error: { code: "request_body_too_deep" },
    });
  });
});

describe("callers", () => {
  it("refuses an apply with no person before it runs: nothing appended, no outcome stored", async () => {
    expect(refusal(await apply({}))).toEqual({ status: 401, error: { code: "caller_unidentified" } });
    expect(await world.log()).toEqual([]);
    expect(await world.outcomeIds()).toEqual([]);
  });

  it("refuses an apply whose credential the host does not accept", async () => {
    expect(refusal(await apply({ person: "unknown-credential" })).error).toEqual({ code: "caller_unidentified" });
  });

  it("asks the host's identity once per request", async () => {
    await apply();

    expect(world.host.identity.asked).toBe(1);
  });

  it.each(["Bearer not-a-token", "bearer not-a-token", "BEARER not-a-token", "Bearer"])(
    "reads %s as an agent's token, and does not ask identity",
    async (authorization) => {
      expect(refusal(await apply({ authorization }))).toEqual({
        status: 401,
        error: { code: "session_token_invalid" },
      });
      expect(world.host.identity.asked).toBe(0);
      expect(await world.log()).toEqual([]);
    },
  );

  it("does not fall back to a person when a bearer token does not check", async () => {
    world.host.identity.signIn("not-a-token", "ada");

    expect(refusal(await apply({ authorization: "Bearer not-a-token" })).error).toEqual({
      code: "session_token_invalid",
    });
  });

  it("reads report-in's caller from nothing but its code: no header, no identity", async () => {
    await apply();
    const code = await codeFor();
    const asked = world.host.identity.asked;

    const answer = await world.post(
      "report_in",
      { commandId: "report", code },
      { authorization: "Bearer not-a-token" },
    );

    expect(answer.status).toBe(200);
    expect(world.host.identity.asked).toBe(asked);
  });
});

describe("refusals", () => {
  it("passes an operation's refusal through with its status and its own fields", async () => {
    await apply();

    // The document keeps the lead, so naming it to terminate is refused, with the key named.
    expect(refusal(await apply(ADA, { commandId: "again", baseVersion: 1, terminate: ["payments/lead"] }))).toEqual({
      status: 422,
      error: { code: "topology_terminate_not_removed", key: "payments/lead" },
    });
    expect(refusal(await apply(ADA, { commandId: "conflict", baseVersion: 3 }))).toEqual({
      status: 409,
      error: { code: "topology_version_conflict", current: 1 },
    });
    expect(refusal(await apply(BEA, { commandId: "bea" }))).toEqual({
      status: 403,
      error: { code: "topology_not_owner" },
    });
  });

  it("answers who may not start a topology as the host says of them: 403 refused, 503 while it cannot tell", async () => {
    world.host.identity.standing("bea-credential", {
      startsTopology: "no",
      makesWorkspaces: "yes",
      raisesLimits: "yes",
    });
    world.host.identity.standing("ada-credential", {
      startsTopology: "unknown",
      makesWorkspaces: "no",
      raisesLimits: "yes",
    });

    expect(refusal(await apply(BEA, { commandId: "bea" }))).toEqual({
      status: 403,
      error: { code: "topology_name_taken" },
    });
    expect(refusal(await apply(ADA, { commandId: "ada" }))).toEqual({
      status: 503,
      error: { code: "topology_start_unknown" },
    });
    expect(await world.outcomeIds()).toHaveLength(1);
  });

  // A lead at the root team and a builder below it, so each kind of change can be made alone.
  const base = { payments: { lead: { role: "lead" }, teams: { api: { builder: { role: "worker" } } } } };
  const api = { builder: { role: "worker" } };
  it.each([
    [
      "a kept key whose role changed",
      { payments: { lead: { role: "worker" }, teams: { api } } },
      {},
      { change: "position_role_changed", key: "payments/lead" },
    ],
  ])(
    "answers a re-apply with %s as 409 topology_reapply_not_supported, with its detail",
    async (_name, teams, rest, detail) => {
      await apply(ADA, { document: { topology: "build", teams: base } });
      const before = await world.log();

      const answer = await apply(ADA, {
        commandId: "again",
        baseVersion: 1,
        document: { topology: "build", teams, ...rest },
      });

      expect(refusal(answer)).toEqual({ status: 409, error: { code: "topology_reapply_not_supported", detail } });
      expect(await world.log()).toEqual(before);
    },
  );

  // Taken since #207: each changes what a charter is made from, and none removes a key or changes its role.
  it.each([
    ["a team added", { payments: { lead: { role: "lead" }, teams: { api, web: {} } } }, {}],
    ["a role's grants changed", base, { roles: { lead: { grants: [] } } }],
    [
      "a role held in a team where it was not",
      { payments: { lead: { role: "lead" }, teams: { api: { ...api, deputy: { role: "lead" } } } } },
      {},
    ],
  ])("answers a re-apply with %s as 200, applying version 2", async (_name, teams, rest) => {
    await apply(ADA, { document: { topology: "build", teams: base } });

    const answer = await apply(ADA, {
      commandId: "again",
      baseVersion: 1,
      document: { topology: "build", teams, ...rest },
    });

    expect(answer.status).toBe(200);
    expect(
      (await world.log()).filter(({ type }) => type === "TopologyApplied").map(({ payload }) => payload.version),
    ).toEqual([1, 2]);
  });

  it("answers a re-apply that only adds a position with its events", async () => {
    await apply();
    const document = { topology: "build", teams: { payments: { lead: { role: "lead" }, deputy: { role: "lead" } } } };

    const answer = await apply(ADA, { commandId: "again", baseVersion: 1, document });

    expect(answer.status).toBe(200);
    const events = (await world.log()).slice(-3);
    expect(events.map((event) => event.type)).toEqual(["TopologyApplied", "PositionCreated", "PositionVersionApplied"]);
    expect(new Set(events.map((event) => event.commandId)).size).toBe(1);
  });

  it("answers a document the core refuses with its issues", async () => {
    expect(refusal(await apply(ADA, { document: { topology: "build", teams: [] } }))).toEqual({
      status: 422,
      error: { code: "topology_invalid", issues: [{ code: "not_object", path: ["teams"] }] },
    });
    expect(refusal(await apply(ADA, { commandId: "other", document: { ...DOCUMENT, topology: "other" } }))).toEqual({
      status: 422,
      error: { code: "topology_name_mismatch" },
    });
  });

  it("issues for the lifetime asked for", async () => {
    await apply();

    expect(issuedEnrolmentCodeAnswer.parse(resultOf(await issue(ADA, { lifetime: 60_000 }))).expiresAt).toBe(80_000);
  });

  it("answers the issuing refusals", async () => {
    await apply();

    expect(refusal(await issue(BEA))).toEqual({ status: 403, error: { code: "enrolment_code_not_owner" } });
    expect(refusal(await issue(ADA, { commandId: "unknown", position: "nowhere" }))).toEqual({
      status: 404,
      error: { code: "position_unknown" },
    });
    expect(refusal(await issue(ADA, { commandId: "short", lifetime: 59_999 }))).toEqual({
      status: 422,
      error: { code: "enrolment_code_lifetime_out_of_range" },
    });
    expect(refusal(await issue(ADA, { commandId: "negative", lifetime: -1 })).error).toEqual({
      code: "request_invalid",
      path: ["lifetime"],
    });
  });

  it("answers the report-in refusals", async () => {
    await apply();
    const code = await codeFor();
    resultOf(await reportIn(code));

    expect(refusal(await reportIn(code, "again"))).toEqual({ status: 409, error: { code: "enrolment_code_used" } });
    const late = await codeFor("late");
    expect(refusal(await reportIn(late, "late", 20_000 + 3_600_000))).toEqual({
      status: 401,
      error: { code: "enrolment_code_expired" },
    });
    expect(refusal(await reportIn(`${late.slice(0, -1)}0`, "forged"))).toEqual({
      status: 401,
      error: { code: "enrolment_code_invalid" },
    });
  });

  it("refuses a text with no code's shape as enrolment_code_invalid, storing nothing", async () => {
    for (const text of ["", "no-dot", `.${"0".repeat(64)}`, `bad/id.${"0".repeat(64)}`]) {
      expect(refusal(await reportIn(text, "shapeless"))).toEqual({
        status: 401,
        error: { code: "enrolment_code_invalid" },
      });
    }
    expect(await world.outcomeIds()).toEqual([]);
  });

  it("checks a text at the length bound, and refuses one past it before checking", async () => {
    // The longest credential a session reports in with is a standing invite's: its mark, a 64-character id, a dot and its 64-digit proof.
    expect(ENROLMENT_CODE_TEXT_MAX).toBe(134);
    const atBound = `pbsi_${"c".repeat(64)}.${"0".repeat(64)}`;

    expect(refusal(await reportIn(atBound)).error).toEqual({ code: "enrolment_code_invalid" });
    expect(refusal(await reportIn(`${atBound}0`)).error).toEqual({ code: "request_invalid", path: ["code"] });
  });

  it("has one answer for every refusal the routes can give", () => {
    expectTypeOf<RefusalCode>().toEqualTypeOf<
      | "route_unknown"
      | "method_not_allowed"
      | "request_content_type_unsupported"
      | "request_body_too_large"
      | "request_body_too_deep"
      | "request_body_not_json"
      | "request_invalid"
      | "standing_invite_in_text"
      | "caller_unidentified"
      | "caller_not_allowed"
      | "session_token_invalid"
      | "session_replaced"
      | "session_position_retired"
      | "mailbox_token_invalid"
      | "topology_invalid"
      | "topology_not_owner"
      | "topology_name_taken"
      | "topology_start_unknown"
      | "topology_version_conflict"
      | "topology_version_moved"
      | "workspace_closed"
      | "workspace_already_closed"
      | "workspace_already_open"
      | "workspace_allowance_reached"
      | "workspace_name_taken"
      | "topology_reapply_not_supported"
      | "topology_name_mismatch"
      | "topology_plan_stale"
      | "topology_plan_not_owner"
      | "topology_terminate_not_removed"
      | "group_not_empty"
      | "group_draining"
      | "group_full"
      | "group_joins_closed"
      | "position_names_exhausted"
      | "client_too_old_for_group"
      | "position_in_group"
      | "group_unknown"
      | "group_role_changed"
      | "topology_too_large"
      | "topology_drain_limit_unused"
      | "limit_not_yours_to_raise"
      | "limit_raise_unknown"
      | "enrolment_code_not_owner"
      | "position_unknown"
      | "position_retired"
      | "enrolment_code_lifetime_out_of_range"
      | "enrolment_code_invalid"
      | "enrolment_code_used"
      | "enrolment_code_position_retired"
      | "enrolment_code_expired"
      | "role_invite_not_owner"
      | "role_unknown"
      | "role_invite_uses_out_of_range"
      | "role_invite_lifetime_out_of_range"
      | "role_invite_invalid"
      | "role_invite_used"
      | "role_invite_expired"
      | "role_invite_outdated"
      | "role_invite_no_position"
      | "standing_invite_not_owner"
      | "standing_invite_list_not_owner"
      | "standing_invite_already_replaced"
      | "standing_invite_replacement_elsewhere"
      | "standing_invite_replacement_not_built"
      | "standing_invite_positions_left_out"
      | "standing_invite_seats_held"
      | "standing_invite_seats_out_of_range"
      | "standing_invite_lifetime_out_of_range"
      | "standing_invite_unknown"
      | "standing_invite_already_revoked"
      | "standing_invite_invalid"
      | "standing_invite_revoked"
      | "standing_invite_expired"
      | "standing_invite_issuer_gone"
      | "standing_invite_already_joined"
      | "standing_invite_outdated"
      | "standing_invite_direct_not_allowed"
      | "standing_invite_no_position"
      | "standing_invite_join_lapsed"
      | "role_binding_not_owner"
      | "role_binding_person_invalid"
      | "role_binding_already_bound"
      | "role_binding_not_bound"
      | "role_binding_limit_reached"
      | "role_binding_last_owner"
      | "message_sender_unknown"
      | "message_sender_not_current"
      | "message_sender_earlier_session"
      | "message_recipient_unknown"
      | "message_recipient_retired"
      | "message_recipient_session_not_current"
      | "message_selection_invalid"
      | "message_selection_stale"
      | "message_too_many_recipients"
      | "position_draining"
      | "send_not_authorised"
      | "send_request_changed"
      | "reply_target_mismatch"
      | "reply_to_person"
      | "message_body_empty"
      | "message_body_too_large"
      | "message_body_invalid"
      | "message_reference_invalid"
      | "send_limit_reached"
      | "mailbox_unknown"
      | "mailbox_session_not_current"
      | "receive_cursor_invalid"
      | "delivery_collection_expired"
      | "delivery_unknown"
      | "delivery_not_handed_over"
      | "delivery_receipt_already_acked"
      | "delivery_receipt_not_acked"
      | "delivery_processing_already_acked"
      | "position_list_not_owner"
      | "position_list_session_unknown"
      | "charter_session_not_current"
      | "position_not_draining"
      | "position_not_in_group"
      | "hand_over_session_not_current"
      | "drain_end_not_owner"
    >();
    // The five codes that mean a later session holds the position, the one that means its position retired, and the
    // one that means the deployment's owner closed the workspace (the owners' ruling on #455, 27 Dec 2026), and no
    // others, tell a session to stop.
    expect(Object.entries(REFUSALS).flatMap(([code, { stop }]) => (stop === true ? [code] : []))).toEqual([
      "session_replaced",
      "session_position_retired",
      "hand_over_session_not_current",
      "message_sender_not_current",
      "charter_session_not_current",
      "mailbox_session_not_current",
      "workspace_closed",
    ]);
  });
});

describe("command ids", () => {
  it("gives two people who pick the same id each their own outcome", async () => {
    const ada = await apply(ADA, { commandId: "same" });
    const bea = await apply(BEA, {
      commandId: "same",
      topology: "other",
      document: { ...DOCUMENT, topology: "other" },
    });

    expect(appliedTopologyAnswer.parse(resultOf(ada)).topology).toBe("build");
    expect(appliedTopologyAnswer.parse(resultOf(bea)).topology).toBe("other");
  });

  it("gives one person's retry their first answer, and appends nothing", async () => {
    const first = await apply();
    const log = await world.log();

    const retry = await apply(ADA, { baseVersion: 0 });

    expect(retry.body).toEqual(first.body);
    expect(await world.log()).toEqual(log);
  });

  it("never gives one person's issued code to another who reuses its command id", async () => {
    await apply();
    resultOf(await issue(ADA, { commandId: "same" }));

    // Before, the operation threw here: the stored outcome was ada's.
    expect(refusal(await issue(BEA, { commandId: "same" })).error).toEqual({ code: "enrolment_code_not_owner" });
  });

  it("keeps one person's id for two operations as two commands", async () => {
    await apply(ADA, { commandId: "same" });

    expect((await issue(ADA, { commandId: "same" })).status).toBe(200);
  });

  it("gives two codes presented under one command id each their own outcome, and a retry its first", async () => {
    await apply();
    const first = reportedInAnswer.parse(resultOf(await reportIn(await codeFor("first"), "same")));
    // Before, the operation threw here: the stored outcome was the first code's.
    const second = reportedInAnswer.parse(resultOf(await reportIn(await codeFor("second"), "same")));

    expect([first.generation, second.generation]).toEqual([1, 2]);
    const retry = reportedInAnswer.parse(resultOf(await reportIn(await codeFor("first"), "same", 40_000)));
    expect(retry.token).toBe(first.token);
  });

  it("stores a digest of 64 hex digits, never the id given", async () => {
    await apply();

    expect(await world.outcomeIds()).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  });
});

describe("role invites to a group", () => {
  const group = "payments/builders";
  const body = { commandId: "invite", topology: "build", group, uses: 3 };
  const invite = (person: string = ADA.person, fields: object = body) =>
    world.post("issue_role_invite", fields, { person, now: 20_000 });

  beforeEach(async () => {
    resultOf(
      await apply(ADA, {
        document: {
          topology: "build",
          teams: { payments: { lead: { role: "lead" }, builders: { role: "worker", up_to: 2 } } },
        },
      }),
    );
  });

  it("replays a join once and frees the place when the session hands over", async () => {
    const answer = issuedRoleInviteAnswer.parse(resultOf(await invite()));
    expect(answer).toMatchObject({ group, team: "payments", role: "worker", uses: 3 });
    expect(resultOf(await invite())).toEqual(answer);
    const before = await world.log();
    expect(before.at(-1)).toMatchObject({
      type: "RoleInviteIssued",
      v: 2,
      payload: { target: { kind: "group", group, role: "worker", appliedIn: 1 } },
    });
    const join = async (id: string) => reportedInAnswer.parse(resultOf(await reportIn(answer.code, id)));
    const first = await join("join");
    expect(await join("join")).toEqual(first);
    await join("other");
    expect(refusal(await reportIn(answer.code, "full")).error).toEqual({ code: "group_full" });
    resultOf(
      await world.post("hand_over", { commandId: "leave" }, { authorization: `Bearer ${first.token}`, now: 31_000 }),
    );
    const next = await join("new");
    expect(next.position).not.toEqual(first.position);
    expect(refusal(await reportIn(answer.code, "spent")).error).toEqual({ code: "role_invite_used" });
  });

  it("separates uses from the live ceiling and invalidates a role change even when undone", async () => {
    const { id } = issuedRoleInviteAnswer.parse(resultOf(await invite()));
    const inviteId = made(roleInviteId(id));
    const key = made(topologyName("build"));
    const position = made(positionId("fresh"));
    const name = made(positionName("maple-otter"));
    const decide = (count: number, exhausted = false) =>
      world.core(
        async (core, host, context) =>
          host.storage.transaction(async (tx) => {
            const { model } = await core.load(tx, RoleInvite, inviteId);
            const { model: topology } = await core.load(tx, core.Topology, key);
            return model.redeem({ commandId: command("try"), invite: inviteId, positions: [] }, [], context, {
              topology,
              position,
              count,
              name: exhausted ? undefined : name,
            });
          }),
        30_000,
      );
    expect(await decide(1)).toMatchObject({ ok: true, value: [{ type: "RoleInviteRedeemed", payload: { position } }] });
    for (const count of [2, 3]) expect(await decide(count)).toMatchObject({ ok: false, error: { code: "group_full" } });
    expect(await decide(1, true)).toMatchObject({ ok: false, error: { code: "position_names_exhausted" } });
    const change = async (baseVersion: number, role: string) =>
      resultOf(
        await apply(ADA, {
          commandId: `change-${baseVersion}`,
          baseVersion,
          document: {
            topology: "build",
            teams: { payments: { lead: { role: "lead" }, builders: { role, up_to: 3 } } },
          },
        }),
      );
    await change(1, "worker");
    expect(await decide(2)).toMatchObject({ ok: true });
    await change(2, "lead");
    await change(3, "worker");
    expect(await decide(0)).toMatchObject({ ok: false, error: { code: "role_invite_outdated" } });
  });

  async function redeemGroup(id: string) {
    const answer = issuedRoleInviteAnswer.parse(resultOf(await invite()));
    const commandId = command(id);
    const inviteId = made(roleInviteId(answer.id));
    const result = await world.core(
      (_core, host, context) => redeemRoleInvite(host, { command: { commandId, invite: inviteId }, context }),
      30_000,
    );
    return { result, commandId, invite: inviteId };
  }

  async function joined() {
    const { result, ...rest } = await redeemGroup("committed-join");
    return { ...rest, ...made(result) };
  }

  it("counts and carries only positions of the requested topology when group keys coincide", async () => {
    const topology = "other";
    const document = { topology, teams: { payments: { builders: { role: "worker", up_to: 1 } } } };
    resultOf(await apply(ADA, { topology, commandId: "other-first", document }));
    await joined();
    const answer = issuedRoleInviteAnswer.parse(
      resultOf(await invite(ADA.person, { ...body, topology, commandId: "other-invite" })),
    );
    const other = made(
      await world.core(
        (_core, host, context) =>
          redeemRoleInvite(host, {
            command: { commandId: command("other-join"), invite: made(roleInviteId(answer.id)) },
            context,
          }),
        30_000,
      ),
    );
    resultOf(await apply(ADA, { topology, commandId: "other-again", baseVersion: 1, document }));
    const carried = (await world.log()).filter((event) => event.type === "PositionVersionApplied");
    expect(carried.map((event) => event.stream.id)).toEqual([other.position]);
  });

  it("opens and binds exactly up to the ceiling, keeps everyone above a lower ceiling and admits only below it", async () => {
    const first = await joined();
    const second = made((await redeemGroup("last-place")).result);
    expect(first.position).not.toBe(second.position);
    const before = await world.log();
    expect(before.slice(-3).map((event) => event.type)).toEqual([
      "RoleInviteRedeemed",
      "PositionCreated",
      "SessionBound",
    ]);
    expect((await redeemGroup("one-too-many")).result).toEqual({ ok: false, error: { code: "group_full" } });
    expect(await world.log()).toEqual(before);
    const document = {
      topology: "build",
      teams: { payments: { lead: { role: "lead" }, builders: { role: "worker", up_to: 1 } } },
    };
    resultOf(await apply(ADA, { commandId: "lower", baseVersion: 1, document }));
    const carried = (await world.log()).filter((event) => event.type === "PositionVersionApplied");
    expect(carried.map((event) => event.stream.id).sort()).toEqual(
      [appliedLead, first.position, second.position].sort(),
    );
    expect((await redeemGroup("above-new-limit")).result).toEqual({ ok: false, error: { code: "group_full" } });
    const end = async (position: string) =>
      resultOf(await world.post("end_session", { commandId: position, topology: "build", position }, ADA));
    await end(first.position);
    expect((await redeemGroup("at-new-limit")).result).toEqual({ ok: false, error: { code: "group_full" } });
    await end(second.position);
    expect((await redeemGroup("below-new-limit")).result.ok).toBe(true);
  });

  it.each(["PositionRetired", "PositionDrainApplied"] as const)(
    "rebuilds past event 50 and keeps the name after %s",
    async (type) => {
      // Put the creations beyond the first page of the workspace log.
      for (let i = 0; i < 50; i++) resultOf(await invite(ADA.person, { ...body, commandId: `padding-${i}` }));
      expect((await world.log()).length).toBeGreaterThan(50);
      const first = await joined();
      const second = made((await redeemGroup("second")).result);
      const indexes = () =>
        world.core((_core, host) =>
          host.storage.transaction(async (tx) => ({
            names: await tx.query("SELECT name FROM position_names ORDER BY name", []),
            open: await tx.query("SELECT position_id FROM group_positions ORDER BY position_id", []),
          })),
        );
      const live = await indexes();
      expect(live.names).toHaveLength(2);
      expect(live.open).toHaveLength(2);
      await world.core(
        (core, host, context) =>
          host.storage.transaction(async (tx) => {
            const stream = { kind: "position", id: first.position };
            made(
              await core.appendEvents(tx, {
                stream,
                expectedVersion: 2,
                recordedAt: context.now,
                events: [
                  {
                    stream,
                    commandId: command("end"),
                    type,
                    v: 2,
                    assertedBy: { kind: "control_plane" },
                    occurredAt: context.now,
                    payload:
                      type === "PositionRetired"
                        ? { topologyVersion: 1, ended: { by: "hand_over", generation: 1 } }
                        : { topologyVersion: 2, generation: 1 },
                  },
                ],
              }),
            );
            await tx.exec("DELETE FROM group_positions", []);
            await tx.exec("DELETE FROM position_names", []);
            await tx.exec("DELETE FROM index_versions WHERE name = 'group_positions'", []);
          }),
        40_000,
      );
      expect(await indexes()).toEqual({ names: live.names, open: [{ position_id: second.position }] });
    },
  );

  it("rejects each disagreement within a stored three-event join", async () => {
    const { position, invite } = await joined();
    const [taken, middle, last] = (await world.log()).slice(-3);
    if (!taken || !middle || !last) throw new Error("Missing join");
    const creation = parseEvent(Position, middle);
    if (creation.type !== "PositionCreated" || creation.payload.origin.kind !== "join")
      throw new Error("Missing group creation");
    const origin = creation.payload.origin;
    const wrong = { kind: "role_invite", id: "other" };
    const standing = { kind: "standing_invite", id: invite };
    const mismatch = /creation that disagrees/;
    expect(redemption([taken, middle, last])).toMatchObject({ position, invite });
    expect(() => redemption([taken, { ...middle, stream: { ...middle.stream, id: "other" } }, last])).toThrow(mismatch);
    for (const credential of [wrong, standing]) {
      const payload = { ...middle.payload, origin: { ...origin, credential } };
      expect(() => redemption([taken, { ...middle, payload }, last])).toThrow(mismatch);
    }
    for (const field of [{ generation: 2 }, { boundBy: wrong }, { boundBy: standing }, { charterVersion: 2 }]) {
      expect(() => redemption([taken, middle, { ...last, payload: { ...last.payload, ...field } }])).toThrow(mismatch);
    }
  });

  it("replays a committed three-event join without consuming another use", async () => {
    const { position, commandId, invite } = await joined();
    const before = await world.log();
    expect(
      await world.core(
        (_core, host, context) => redeemRoleInvite(host, { command: { commandId, invite }, context }),
        40_000,
      ),
    ).toEqual({
      ok: true,
      value: { position, generation: 1, charterVersion: 1 },
    });
    expect(await world.log()).toEqual(before);
  });

  it("refuses an enrolment code and requires a sender that understands session returns", async () => {
    const { position } = await joined();
    expect(refusal(await issue(ADA, { position }))).toEqual({ status: 409, error: { code: "position_in_group" } });
    for (const to of [
      { kind: "position", position },
      { kind: "session", position, generation: 1 },
    ]) {
      const send = { topology: "build", kind: "direct", body: "Review the change", to };
      expect(refusal(await world.post("send", { ...send, commandId: `old-${to.kind}` }, ADA))).toEqual({
        status: 409,
        error: { code: "client_too_old_for_group" },
      });
      expect(
        (
          await world.post(
            "send",
            { ...send, commandId: `new-${to.kind}` },
            { ...ADA, headers: { "politburo-sessions": "reads" } },
          )
        ).status,
      ).toBe(200);
    }
  });

  it("checks management before revealing the group, and rejects mixed targets", async () => {
    const missing = { ...body, group: "payments/absent" };
    expect(refusal(await invite(BEA.person, missing))).toMatchObject({ error: { code: "role_invite_not_owner" } });
    expect(refusal(await invite(ADA.person, missing))).toMatchObject({ error: { code: "group_unknown" } });
    expect(refusal(await invite(ADA.person, { ...body, role: "worker" }))).toMatchObject({
      error: { code: "request_invalid" },
    });
  });
});

describe("role invites", () => {
  // The apply gives ids in key order: payments/lead, then payments/worker-1 and -2.
  const TEAM = {
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 } } },
  };
  const [WORKER_1, WORKER_2] = ["id-2", "id-3"];

  function inviteTo(options: { readonly person?: string } = ADA, body: object = {}) {
    return world.post(
      "issue_role_invite",
      { commandId: "invite", topology: "build", team: "payments", role: "worker", uses: 2, ...body },
      { ...options, now: 20_000 },
    );
  }

  async function inviteText(body: object = {}): Promise<string> {
    return issuedRoleInviteAnswer.parse(resultOf(await inviteTo(ADA, body))).code;
  }

  beforeEach(async () => {
    resultOf(await apply(ADA, { document: TEAM }));
  });

  it("issues an invite to a role in a team, its text in the answer", async () => {
    expect(issuedRoleInviteAnswer.parse(resultOf(await inviteTo()))).toEqual({
      id: "id-4",
      topology: "build",
      team: "payments",
      role: "worker",
      uses: 2,
      expiresAt: 20_000 + 3_600_000,
      code: expect.stringMatching(/^id-4\.[0-9a-f]{64}$/),
    });
  });

  it("gives two sessions that report in with one invite two positions, each with its charter", async () => {
    const text = await inviteText();

    const first = reportedInAnswer.parse(resultOf(await reportIn(text, "join-a")));
    const second = reportedInAnswer.parse(resultOf(await reportIn(text, "join-b")));

    expect([first, second].map(({ position, key, role, generation }) => ({ position, key, role, generation }))).toEqual(
      [
        { position: WORKER_1, key: "payments/worker-1", role: "worker", generation: 1 },
        { position: WORKER_2, key: "payments/worker-2", role: "worker", generation: 1 },
      ],
    );
    expect(first.charters.map(({ version, team, role }) => ({ version, team, role }))).toEqual([
      { version: 1, team: "payments", role: "worker" },
    ]);
  });

  it("gives a retry under the same command id the position and token it gave first, and redeems nothing again", async () => {
    const text = await inviteText();
    const first = reportedInAnswer.parse(resultOf(await reportIn(text, "join-a")));
    const length = (await world.log()).length;

    const retry = reportedInAnswer.parse(resultOf(await reportIn(text, "join-a", 40_000)));

    expect([retry.position, retry.generation, retry.token]).toEqual([first.position, first.generation, first.token]);
    expect(await world.log()).toHaveLength(length);
  });

  it("refuses a session once the invite's uses are taken", async () => {
    const text = await inviteText({ uses: 1 });
    resultOf(await reportIn(text, "join-a"));

    expect(refusal(await reportIn(text, "join-b"))).toEqual({ status: 409, error: { code: "role_invite_used" } });
  });

  it("refuses a session when none of the invite's positions is free", async () => {
    const text = await inviteText();
    // The second worker is held by a session that reported in with a code of its own.
    const code = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: "code", topology: "build", position: WORKER_2 },
          { ...ADA, now: 20_000 },
        ),
      ),
    ).code;
    resultOf(await reportIn(code, "enrol"));
    resultOf(await reportIn(text, "join-a"));

    expect(refusal(await reportIn(text, "join-b"))).toEqual({
      status: 409,
      error: { code: "role_invite_no_position" },
    });
  });

  it("refuses an invite whose time is past", async () => {
    const text = await inviteText();

    expect(refusal(await reportIn(text, "join-a", 20_000 + 3_600_000))).toEqual({
      status: 401,
      error: { code: "role_invite_expired" },
    });
  });

  it("refuses an invite whose text was changed as it refuses a code, storing nothing", async () => {
    const text = await inviteText();
    const outcomes = await world.outcomeIds();
    const last = text.at(-1) === "0" ? "1" : "0";

    expect(refusal(await reportIn(`${text.slice(0, -1)}${last}`, "join-a"))).toEqual({
      status: 401,
      error: { code: "enrolment_code_invalid" },
    });
    expect(await world.outcomeIds()).toEqual(outcomes);
  });

  it("answers the issuing refusals", async () => {
    expect(refusal(await inviteTo(BEA))).toEqual({ status: 403, error: { code: "role_invite_not_owner" } });
    expect(refusal(await inviteTo(ADA, { commandId: "lead", role: "owner" }))).toEqual({
      status: 404,
      error: { code: "role_unknown" },
    });
    expect(refusal(await inviteTo(ADA, { commandId: "three", uses: 3 }))).toEqual({
      status: 422,
      error: { code: "role_invite_uses_out_of_range" },
    });
    expect(refusal(await inviteTo(ADA, { commandId: "long", lifetime: 8 * 24 * 3_600_000 }))).toEqual({
      status: 422,
      error: { code: "role_invite_lifetime_out_of_range" },
    });
    expect(refusal(await inviteTo(ADA, { commandId: "path", team: "payments//web" }))).toEqual({
      status: 400,
      error: { code: "request_invalid", path: ["team"] },
    });
  });

  it("stores no part of the invite's text in any table", async () => {
    const text = await inviteText();
    resultOf(await reportIn(text, "join-a"));

    const values = await world.everyValue();
    // The search can find what it looks for: the invite's id is stored, in the log.
    expect(values.some((value) => typeof value === "string" && value.includes("id-4"))).toBe(true);
    const mac = text.slice(text.lastIndexOf(".") + 1);
    for (const part of [text, mac, mac.slice(0, 16), mac.slice(-16)]) {
      expect(values.filter((value) => typeof value === "string" && value.includes(part))).toEqual([]);
    }
  });
});
