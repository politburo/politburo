import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { appliedTopologyAnswer } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAULT_POINTER } from "../host-answer/host-answer.ts";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";

// The Worker as a client meets it: every request goes through its default
// export, `exports.default.fetch`, to the workspace's object and the core.
// Each test names workspaces of its own, so no two tests share an object.

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };
const ROUTE_UNKNOWN = { status: 404, body: { error: { code: "route_unknown" } } };

type Answer = { readonly status: number; readonly body: unknown };

/** A request's credential: the whole `Authorization` header, or none. */
type Credential = { readonly authorization?: string };

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

const AS_OWNER: Credential = { authorization: `Owner ${ownerToken()}` };
const NO_CREDENTIAL: Credential = {};

function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function send(path: string, init: RequestInit = {}): Promise<Answer> {
  const response = await exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
  return { status: response.status, body: await response.json() };
}

function post(path: string, request: Credential & { readonly body: unknown }): Promise<Answer> {
  const { authorization, body } = request;
  return send(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify(body),
  });
}

function apply(workspace: string, credential: Credential): Promise<Answer> {
  return post(`/w/${workspace}/v1/apply_topology`, {
    ...credential,
    body: { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
  });
}

// The tables the workspace's database holds, the platform's own aside.
function tablesOf(workspace: string): Promise<readonly unknown[]> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) =>
    instance.storage.transaction((tx) =>
      tx.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'", []),
    ),
  );
}

afterEach(() => vi.restoreAllMocks());

describe("the Worker's routing", () => {
  it("passes /w/<workspace>/v1/<operation> to the workspace, whose core answers", async () => {
    const answer = await apply("routing-alpha", AS_OWNER);

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ result: { topology: "build", version: 1 } });
  });

  it("passes the core what follows /v1/, so the core judges the operation and the method", async () => {
    const [unknown, wrongMethod] = await Promise.all([
      post("/w/routing-beta/v1/no_such_operation", { ...AS_OWNER, body: {} }),
      send("/w/routing-beta/v1/apply_topology", { method: "GET", headers: { authorization: `Owner ${ownerToken()}` } }),
    ]);

    expect([unknown, wrongMethod]).toEqual([
      ROUTE_UNKNOWN,
      { status: 405, body: { error: { code: "method_not_allowed" } } },
    ]);
  });

  it("keeps the library sign-in and session routes private on GET", async () => {
    for (const path of ["/api/auth/magic-link/verify", "/api/auth/get-session"]) {
      expect(await send(path)).toEqual(ROUTE_UNKNOWN);
    }
  });

  it("answers 404 for any other path, before any workspace", async () => {
    const paths = [
      "/",
      "/v1/apply_topology",
      "/api/auth/sign-in/magic-link",
      "/api/auth/magic-link/verify",
      "/api/auth/get-session",
      "/w/routing-gamma",
      "/w/routing-gamma/v1",
      "/w/routing-gamma/v2/apply_topology",
      "/x/routing-gamma/v1/apply_topology",
      "/w/routing-gamma/extra/v1/apply_topology",
    ];

    const answers = await Promise.all(paths.map((path) => post(path, { ...AS_OWNER, body: {} })));

    expect(answers).toEqual(paths.map(() => ROUTE_UNKNOWN));
    expect(await tablesOf("routing-gamma")).toEqual([]);
  });

  it("answers 404 for a workspace outside the id syntax", async () => {
    const workspaces = ["", "-leading-dash", "a.b", "a%2Fb", "a%20b", "é", "a".repeat(65)];

    const answers = await Promise.all(workspaces.map((workspace) => apply(workspace, AS_OWNER)));

    expect(answers).toEqual(workspaces.map(() => ROUTE_UNKNOWN));
  });

  it("routes a workspace whose id is 64 characters, the longest the syntax allows", async () => {
    expect((await apply("w".repeat(64), AS_OWNER)).status).toBe(200);
  });
});

describe("a workspace never opened", () => {
  it("is 404 to anyone but the owner, and is left with no table", async () => {
    const workspace = "unopened-alpha";

    const answers = [
      await apply(workspace, NO_CREDENTIAL),
      await apply(workspace, { authorization: `Owner ${ownerToken().slice(0, -1)}x` }),
      await apply(workspace, { authorization: "Bearer not-a-session-token" }),
      await post(`/w/${workspace}/v1/report_in`, { body: { commandId: "report", code: "code.00" } }),
      await send(`/w/${workspace}/v1/receive`, { method: "GET" }),
      // The platform run's ask of a workspace's object, which waits for this answer (#545).
      await send(`/w/${workspace}/v1/settle_probe`, { method: "GET" }),
    ];

    expect(answers).toEqual(answers.map(() => ROUTE_UNKNOWN));
    expect(await tablesOf(workspace)).toEqual([]);
  });

  it("is opened by the owner's first apply: the owner's other routes before it are unknown and leave no table (#420 part 3c)", async () => {
    const workspace = "unopened-beta";

    const listed = await post(`/w/${workspace}/v1/list_positions`, { ...AS_OWNER, body: {} });
    const unknown = await post(`/w/${workspace}/v1/no_such_operation`, { ...AS_OWNER, body: {} });

    expect([listed, unknown]).toEqual([ROUTE_UNKNOWN, ROUTE_UNKNOWN]);
    expect(await tablesOf(workspace)).toEqual([]);
    expect((await apply(workspace, AS_OWNER)).status).toBe(200);
    expect(await apply(workspace, NO_CREDENTIAL)).toEqual({
      status: 401,
      body: { error: { code: "caller_unidentified" } },
    });
  });

  it("stays unknown to all but the owner's apply after an apply the core refused, which writes its tables", async () => {
    const workspace = "unopened-gamma";

    const refused = await post(`/w/${workspace}/v1/apply_topology`, {
      ...AS_OWNER,
      body: { commandId: "too-far", topology: "build", baseVersion: 3, document: TEAM },
    });

    expect(refused.status).toBe(409);
    expect(await tablesOf(workspace)).not.toEqual([]);
    expect(await apply(workspace, NO_CREDENTIAL)).toEqual(ROUTE_UNKNOWN);
    expect(await post(`/w/${workspace}/v1/list_positions`, { ...AS_OWNER, body: {} })).toEqual(ROUTE_UNKNOWN);
  });
});

describe("workspaces", () => {
  it("share nothing: what is applied in one is unknown in the other", async () => {
    const applied = await apply("apart-alpha", AS_OWNER);
    const position = appliedTopologyAnswer.parse(resultOf(applied)).positions[0]?.id;

    const issued = await post("/w/apart-beta/v1/issue_enrolment_code", {
      ...AS_OWNER,
      body: { commandId: "issue", topology: "build", position },
    });
    const appliedAgain = await apply("apart-beta", AS_OWNER);

    // No topology is applied in the second yet, so it is unknown there to the owner too (#420 part 3c).
    expect(issued).toEqual(ROUTE_UNKNOWN);
    expect(appliedAgain.status).toBe(200);
    expect(appliedAgain.body).toMatchObject({ result: { version: 1 } });
  });
});

describe("the owner", () => {
  it("is the caller presenting the deployment's owner token, and applies a topology", async () => {
    expect((await apply("owner-alpha", AS_OWNER)).status).toBe(200);
  });

  it("is nobody for a wrong token, the token as a bearer token, or no credential", async () => {
    const workspace = "owner-beta";
    await apply(workspace, AS_OWNER);

    const answers = [
      await apply(workspace, { authorization: `Owner ${ownerToken().slice(0, -1)}x` }),
      await apply(workspace, { authorization: `Bearer ${ownerToken()}` }),
      await apply(workspace, NO_CREDENTIAL),
    ];

    expect(answers).toEqual([
      { status: 401, body: { error: { code: "caller_unidentified" } } },
      { status: 401, body: { error: { code: "session_token_invalid" } } },
      { status: 401, body: { error: { code: "caller_unidentified" } } },
    ]);
  });
});

describe("a fault", () => {
  it("is answered 500 with a fixed body, and logged with no secret", async () => {
    const workspace = "fault-alpha";
    await apply(workspace, AS_OWNER);
    // Corrupt storage: the table of command outcomes is gone, so the next command throws in the core.
    await runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) => tx.exec("DROP TABLE command_outcomes", [])),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const answer = await post(`/w/${workspace}/v1/apply_topology`, {
      ...AS_OWNER,
      body: { commandId: "again", topology: "build", baseVersion: 1, document: TEAM },
    });

    expect(answer).toEqual({ status: 500, body: { error: { code: "fault" } } });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]?.at(0)).toBe("Politburo: a fault in the workspace object");
    expect(logged.mock.calls[0]?.at(-1)).toBe(FAULT_POINTER);
    const text = JSON.stringify(logged.mock.calls);
    expect(text).toContain("command_outcomes");
    for (const secret of [ownerToken(), env.DEPLOYMENT_SECRET ?? ""]) {
      expect(text).not.toContain(secret.slice(0, 16));
      expect(text).not.toContain(secret.slice(-16));
    }
  });

  it("is what the object makes of a name outside the id syntax, or of no name, which only a call bypassing the Worker gives", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = (): Request => new Request(`${ORIGIN}/v1/apply_topology`, { method: "POST" });

    const responses = [
      await env.WORKSPACE.getByName("a.b").fetch(request()),
      await env.WORKSPACE.get(env.WORKSPACE.newUniqueId()).fetch(request()),
    ];

    const answers = await Promise.all(
      responses.map(async (response) => ({ status: response.status, body: await response.json() })),
    );
    expect(answers).toEqual([
      { status: 500, body: { error: { code: "fault" } } },
      { status: 500, body: { error: { code: "fault" } } },
    ]);
    expect(logged).toHaveBeenCalledTimes(2);
  });
});
