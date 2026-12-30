import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  DOCUMENT,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
  roleBindingAnswer,
} from "./http-operations.ts";

// Given a topology ada applied, and so owns, and people signed in to the
// host, when a request to bind or unbind a role over HTTP, then the answer,
// the log and what the people bound may then do.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;

async function applied(): Promise<string> {
  const answer = await world.post(
    "apply_topology",
    { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
    ADA,
  );
  const [lead] = appliedTopologyAnswer.parse(resultOf(answer)).positions;
  if (lead === undefined) throw new Error("The apply made no position");
  return lead.id;
}

function bind(from: PostOptions, person: string, body: object = {}): Promise<Answer> {
  return world.post("bind_role", { commandId: "bind", topology: "build", person, role: "owner", ...body }, from);
}

function unbind(from: PostOptions, person: string, body: object = {}): Promise<Answer> {
  return world.post("unbind_role", { commandId: "unbind", topology: "build", person, role: "owner", ...body }, from);
}

function issue(from: PostOptions, position: string, commandId = "issue"): Promise<Answer> {
  return world.post("issue_enrolment_code", { commandId, topology: "build", position }, from);
}

function refusal(answer: Answer): { readonly status: number; readonly error: unknown } {
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("error" in body)) {
    throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return { status: answer.status, error: body.error };
}

const roleEvents = async () =>
  (await world.log()).filter((event) => event.type === "RoleBound" || event.type === "RoleUnbound");

describe("an owner binds and unbinds a role", () => {
  it("binds a person, who may then do what an owner does, and answers with the binding", async () => {
    const lead = await applied();

    const bound = await bind(ADA, "bea");

    expect(roleBindingAnswer.parse(resultOf(bound))).toEqual({ topology: "build", person: "bea", role: "owner" });
    expect((await roleEvents()).at(-1)).toMatchObject({
      type: "RoleBound",
      assertedBy: { kind: "person", id: "ada" },
      payload: { person: "bea", role: "owner", boundBy: { kind: "person", id: "ada" } },
    });
    expect(issuedEnrolmentCodeAnswer.parse(resultOf(await issue(BEA, lead))).position).toBe(lead);
  });

  it("lets another owner unbind a person while the workspace is closed", async () => {
    world.host.identity.signIn("owner-credential", "olu");
    world.host.identity.ownDeployment("owner-credential");
    await applied();
    resultOf(await bind(ADA, "bea"));
    resultOf(await world.post("close_workspace", { commandId: "close" }, { person: "owner-credential" }));
    world.host.identity.signsIn("ada", "removed");

    const unbound = await unbind(BEA, "ada");

    expect(unbound.status).toBe(200);
    expect((await roleEvents()).at(-1)).toMatchObject({
      type: "RoleUnbound",
      assertedBy: { kind: "person", id: "bea" },
      payload: { person: "ada", role: "owner" },
    });
  });

  it("unbinds a person, who may then no longer do what an owner does", async () => {
    const lead = await applied();
    resultOf(await bind(ADA, "bea"));

    const unbound = await unbind(ADA, "bea");

    expect(roleBindingAnswer.parse(resultOf(unbound))).toEqual({ topology: "build", person: "bea", role: "owner" });
    expect((await roleEvents()).at(-1)).toMatchObject({
      type: "RoleUnbound",
      assertedBy: { kind: "person", id: "ada" },
      payload: { person: "bea", role: "owner", unboundBy: { kind: "person", id: "ada" } },
    });
    expect(refusal(await issue(BEA, lead))).toEqual({ status: 403, error: { code: "enrolment_code_not_owner" } });
  });

  it("lets a second owner unbind the first", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));

    expect((await unbind(BEA, "ada")).status).toBe(200);
  });
});

describe("refusals", () => {
  it("refuses a person who is not an owner, for a topology that exists or one that does not", async () => {
    await applied();

    expect(refusal(await bind(BEA, "cat"))).toEqual({ status: 403, error: { code: "role_binding_not_owner" } });
    expect(refusal(await unbind(BEA, "ada"))).toEqual({ status: 403, error: { code: "role_binding_not_owner" } });
    expect(refusal(await bind(ADA, "cat", { topology: "never" }))).toEqual({
      status: 403,
      error: { code: "role_binding_not_owner" },
    });
  });

  it("answers the bindings' own refusals with their statuses", async () => {
    await applied();

    expect(refusal(await bind(ADA, "ada"))).toEqual({ status: 409, error: { code: "role_binding_already_bound" } });
    expect(refusal(await unbind(ADA, "cat"))).toEqual({ status: 409, error: { code: "role_binding_not_bound" } });
    expect(refusal(await unbind(ADA, "ada", { commandId: "last" }))).toEqual({
      status: 409,
      error: { code: "role_binding_last_owner" },
    });
    expect(refusal(await bind(ADA, "", { commandId: "empty" }))).toEqual({
      status: 422,
      error: { code: "role_binding_person_invalid" },
    });
  });

  it("refuses a hundred and first binding", async () => {
    await applied();
    // Ada's own binding is the first; 99 more fill the topology.
    for (let n = 1; n < 100; n += 1) resultOf(await bind(ADA, `person-${n}`, { commandId: `bind-${n}` }));

    expect(refusal(await bind(ADA, "one-too-many", { commandId: "past" }))).toEqual({
      status: 409,
      error: { code: "role_binding_limit_reached" },
    });
  }, 60_000);

  it("refuses a session: binding is for people", async () => {
    const lead = await applied();
    const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(await issue(ADA, lead)));
    const { token } = reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: "report", code })));

    for (const answer of [
      await bind({ authorization: `Bearer ${token}` }, "bea"),
      await unbind({ authorization: `Bearer ${token}` }, "ada"),
    ]) {
      expect(refusal(answer)).toEqual({ status: 403, error: { code: "caller_not_allowed" } });
    }
  });

  it("removes only admin from a dual holder without asking who else can sign in", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));
    resultOf(await bind(ADA, "bea", { commandId: "admin", role: "admin" }));
    world.host.identity.signsIn("ada", "unavailable");
    expect(resultOf(await unbind(ADA, "bea", { role: "admin" }))).toMatchObject({ role: "admin" });
  });

  it("allows an owner to bind and unbind an admin", async () => {
    await applied();
    expect(resultOf(await bind(ADA, "bea", { role: "admin" }))).toMatchObject({ role: "admin" });
    expect(refusal(await bind(BEA, "cat"))).toMatchObject({ error: { code: "role_binding_not_owner" } });
    expect(resultOf(await unbind(ADA, "bea", { role: "admin" }))).toMatchObject({ role: "admin" });
  });

  it("refuses a role that is not built in, saying where, and stores nothing", async () => {
    await applied();
    const log = await world.log();

    expect(refusal(await bind(ADA, "bea", { role: "operator" }))).toEqual({
      status: 400,
      error: { code: "request_invalid", path: ["role"] },
    });
    expect(await world.log()).toEqual(log);
  });
});

describe("counting only owners who can still sign in (#462 part 4)", () => {
  it("refuses an owner's unbind of themself where the other owner cannot sign in, removed or never held", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));
    resultOf(await bind(ADA, "cat", { commandId: "cat" }));
    world.host.identity.signsIn("bea", "removed");
    world.host.identity.signsIn("cat", "never_held");

    expect(refusal(await unbind(ADA, "ada"))).toEqual({ status: 409, error: { code: "role_binding_last_owner" } });
    expect(await roleEvents()).toHaveLength(3);
  });

  it("unbinds while one other owner can sign in, and unbinds one who cannot", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));
    resultOf(await bind(ADA, "cat", { commandId: "cat" }));
    world.host.identity.signsIn("bea", "removed");

    expect((await unbind(ADA, "bea")).status).toBe(200);
    expect((await unbind(ADA, "ada", { commandId: "self" })).status).toBe(200);
    expect((await roleEvents()).map((event) => event.type)).toEqual([
      "RoleBound",
      "RoleBound",
      "RoleBound",
      "RoleUnbound",
      "RoleUnbound",
    ]);
  });

  it("asks the host about the other owners in the order bound, stopping at the first who signs in", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));
    resultOf(await bind(ADA, "cat", { commandId: "cat" }));
    // Asked of cat, the host could not answer: the unbind would throw.
    world.host.identity.signsIn("cat", "unavailable");

    expect((await unbind(ADA, "ada")).status).toBe(200);
  });

  it("asks the host nothing for a caller who is not an owner, or a person who holds no owner's role", async () => {
    await applied();
    world.host.identity.signsIn("ada", "unavailable");

    expect(refusal(await unbind(BEA, "ada"))).toEqual({ status: 403, error: { code: "role_binding_not_owner" } });
    expect(refusal(await unbind(ADA, "cat"))).toEqual({ status: 409, error: { code: "role_binding_not_bound" } });
  });

  it("waits, storing nothing, while the host cannot tell whether the other owner signs in", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));
    world.host.identity.signsIn("bea", "unavailable");

    await expect(unbind(ADA, "ada")).rejects.toThrow(/cannot tell whether bea signs in/);
    world.host.identity.signsIn("bea", "signs_in");

    expect((await unbind(ADA, "ada")).status).toBe(200);
  });
});

describe("command ids", () => {
  it("gives a retried bind its first answer, and appends nothing", async () => {
    await applied();
    const first = await bind(ADA, "bea");
    const log = await world.log();

    const retry = await bind(ADA, "bea");

    expect(retry.body).toEqual(first.body);
    expect(await world.log()).toEqual(log);
  });

  it("answers an id reused for another person with the binding the id stands for", async () => {
    await applied();
    resultOf(await bind(ADA, "bea"));

    expect(roleBindingAnswer.parse(resultOf(await bind(ADA, "cat"))).person).toBe("bea");
  });

  it("keeps two people's same id as two commands, and a bind's id apart from an unbind's", async () => {
    await applied();
    resultOf(await bind(ADA, "bea", { commandId: "same" }));

    // Bea's command is her own, judged afresh, and not ada's answer.
    expect(roleBindingAnswer.parse(resultOf(await bind(BEA, "cat", { commandId: "same" }))).person).toBe("cat");
    expect(roleBindingAnswer.parse(resultOf(await unbind(ADA, "cat", { commandId: "same" }))).person).toBe("cat");
    expect((await roleEvents()).map((event) => event.type)).toEqual([
      "RoleBound",
      "RoleBound",
      "RoleBound",
      "RoleUnbound",
    ]);
  });
});
