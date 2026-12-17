import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { appliedTopologyAnswer } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";

// The Worker as a client meets it: every request goes through its default
// export, `exports.default.fetch`, to the workspace's object and the core.
// Each test names workspaces of its own, so no two tests share an object.

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

type Answer = { readonly status: number; readonly body: unknown };

function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

function ownerToken(): string {
  if (env.OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");
  return env.OWNER_TOKEN;
}

async function send(path: string, init: RequestInit = {}): Promise<Answer> {
  const response = await exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
  return { status: response.status, body: await response.json() };
}

function post(path: string, body: unknown, authorization?: string): Promise<Answer> {
  return send(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify(body),
  });
}

function asOwner(): string {
  return `Owner ${ownerToken()}`;
}

function apply(workspace: string, authorization: string | undefined): Promise<Answer> {
  return post(
    `/w/${workspace}/v1/apply_topology`,
    { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
    authorization,
  );
}

afterEach(() => vi.restoreAllMocks());

describe("the Worker's routing", () => {
  it("passes /w/<workspace>/v1/<operation> to the workspace, whose core answers", async () => {
    const answer = await apply("routing-alpha", asOwner());

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ result: { topology: "build", version: 1 } });
  });

  it("passes the core what follows /v1/, so the core judges the operation and the method", async () => {
    const [unknown, wrongMethod] = await Promise.all([
      post("/w/routing-beta/v1/no_such_operation", {}),
      send("/w/routing-beta/v1/apply_topology", { method: "GET" }),
    ]);

    expect([unknown, wrongMethod]).toEqual([
      { status: 404, body: { error: { code: "route_unknown" } } },
      { status: 405, body: { error: { code: "method_not_allowed" } } },
    ]);
  });

  it("answers 404 for any other path, before any workspace", async () => {
    const paths = [
      "/",
      "/v1/apply_topology",
      "/w/routing-gamma",
      "/w/routing-gamma/v1",
      "/w/routing-gamma/v2/apply_topology",
      "/x/routing-gamma/v1/apply_topology",
      "/w/routing-gamma/extra/v1/apply_topology",
    ];

    const answers = await Promise.all(paths.map((path) => post(path, {})));

    expect(answers).toEqual(paths.map(() => ({ status: 404, body: { error: { code: "route_unknown" } } })));
  });

  it("answers 404 for a workspace outside the id syntax", async () => {
    const workspaces = ["", "-leading-dash", "a.b", "a%2Fb", "a%20b", "é", "a".repeat(65)];

    const answers = await Promise.all(workspaces.map((workspace) => apply(workspace, asOwner())));

    expect(answers).toEqual(workspaces.map(() => ({ status: 404, body: { error: { code: "route_unknown" } } })));
  });

  it("routes a workspace whose id is 64 characters, the longest the syntax allows", async () => {
    expect((await apply("w".repeat(64), asOwner())).status).toBe(200);
  });
});

describe("workspaces", () => {
  it("share nothing: what is applied in one is unknown in the other", async () => {
    const applied = await apply("apart-alpha", asOwner());
    const position = appliedTopologyAnswer.parse(resultOf(applied)).positions[0]?.id;

    const issued = await post(
      "/w/apart-beta/v1/issue_enrolment_code",
      { commandId: "issue", topology: "build", position },
      asOwner(),
    );
    const appliedAgain = await apply("apart-beta", asOwner());

    expect(issued).toEqual({ status: 403, body: { error: { code: "enrolment_code_not_owner" } } });
    expect(appliedAgain.status).toBe(200);
    expect(appliedAgain.body).toMatchObject({ result: { version: 1 } });
  });
});

describe("the owner", () => {
  it("is the caller presenting the deployment's owner token, and applies a topology", async () => {
    expect((await apply("owner-alpha", asOwner())).status).toBe(200);
  });

  it("is nobody for a wrong token, the token as a bearer token, or no credential", async () => {
    const answers = [
      await apply("owner-beta", `Owner ${ownerToken().slice(0, -1)}x`),
      await apply("owner-beta", `Bearer ${ownerToken()}`),
      await apply("owner-beta", undefined),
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
    await apply(workspace, asOwner());
    // Corrupt storage: the table of command outcomes is gone, so the next command throws in the core.
    await runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) => tx.exec("DROP TABLE command_outcomes", [])),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const answer = await post(
      `/w/${workspace}/v1/apply_topology`,
      { commandId: "again", topology: "build", baseVersion: 1, document: TEAM },
      `Owner ${ownerToken()}`,
    );

    expect(answer).toEqual({ status: 500, body: { error: { code: "fault" } } });
    expect(logged).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(logged.mock.calls);
    expect(text).toContain("command_outcomes");
    for (const secret of [ownerToken(), env.DEPLOYMENT_SECRET ?? ""]) {
      expect(text).not.toContain(secret.slice(0, 16));
      expect(text).not.toContain(secret.slice(-16));
    }
  });

  it("is what the object makes of a workspace outside the id syntax, which only a call that bypasses the Worker can send", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await env.WORKSPACE.getByName("fault-beta").serve(
      "a.b",
      new Request(`${ORIGIN}/v1/apply_topology`, { method: "POST" }),
    );

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 500,
      body: { error: { code: "fault" } },
    });
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
