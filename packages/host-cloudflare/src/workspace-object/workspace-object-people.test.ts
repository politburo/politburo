import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { type OperationName, Secret } from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIRECTORY_NAME, type DirectoryObject } from "../directory-object/directory-object.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import type { WorkspaceObject } from "./workspace-object.ts";

// The deployment's people through the Worker (#420): a person token reads as
// its person only while the directory holds them, at its generation, on
// every route a person may call; and a person's call waits on a directory
// that cannot answer, as no other call does.

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

// Whether each route's caller rule takes a person: `person`,
// `person_or_session` and `receiver` in the core's table of operations do.
// Typed over every route, so the compiler asks about a route added.
const TAKES_PERSON: Readonly<Record<OperationName, "takes_person" | "takes_no_person">> = {
  apply_topology: "takes_person",
  plan_topology: "takes_person",
  issue_enrolment_code: "takes_person",
  issue_role_invite: "takes_person",
  report_in: "takes_no_person",
  bind_role: "takes_person",
  unbind_role: "takes_person",
  send: "takes_person",
  receive: "takes_person",
  fetch: "takes_person",
  fetch_return: "takes_person",
  list_returns: "takes_person",
  list_sent: "takes_no_person",
  ack_receipt: "takes_person",
  ack_processing: "takes_person",
  issue_mailbox_token: "takes_no_person",
  heartbeat: "takes_no_person",
  fetch_charter: "takes_no_person",
  list_positions: "takes_person",
  hand_over: "takes_no_person",
  end_drain: "takes_person",
};

const PERSON_ROUTES = Object.entries(TAKES_PERSON)
  .filter(([, takes]) => takes === "takes_person")
  .map(([route]) => route);

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

function directory(): DurableObjectStub<DirectoryObject> {
  if (env.DIRECTORY === undefined) throw new Error("The test configuration binds DIRECTORY");
  return env.DIRECTORY.get(env.DIRECTORY.idFromName(DIRECTORY_NAME));
}

function request(path: string, authorization?: string, body: unknown = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify(body),
  });
}

async function answer(path: string, authorization?: string, body?: unknown) {
  const response = await exports.default.fetch(request(path, authorization, body));
  return { status: response.status, body: await response.json() };
}

async function tokenFor(person: string, generation: number): Promise<string> {
  const key = await PersonTokenKey.derive(new Secret(required(env.DEPLOYMENT_SECRET, "DEPLOYMENT_SECRET")));
  return (await key.sign({ person, generation })).reveal();
}

async function openedBy(workspace: string): Promise<void> {
  const applied = await answer(
    `/w/${workspace}/v1/apply_topology`,
    `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`,
    {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    },
  );
  expect(applied.status).toBe(200);
}

function setInDirectory(statement: string, params: readonly (string | number)[]): Promise<void> {
  return runInDurableObject(directory(), (instance: DirectoryObject) =>
    instance.storage.transaction((tx) => tx.exec(statement, params)),
  );
}

// Gives the workspace's object a directory of the test's own: one whose every
// call fails, or one that counts the calls made to it.
function giveDirectory(workspace: string, person: (id: string) => Promise<unknown>): Promise<void> {
  const stub = { person };
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) => {
    Object.defineProperty(instance, "env", {
      value: { ...env, DIRECTORY: { idFromName: () => DIRECTORY_NAME, get: () => stub } },
    });
  });
}

describe("a person token through the Worker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads as nobody on every route a person may call, once its generation is earlier or its person removed", async () => {
    const workspace = "people-every-route";
    await openedBy(workspace);
    const renewed = await directory().addPerson({ name: "Renewed", workspaces: 0 });
    const removed = await directory().addPerson({ name: "Removed", workspaces: 0 });
    const earlier = await tokenFor(renewed.id, 1);
    await setInDirectory("UPDATE people SET generation = 2 WHERE id = ?", [renewed.id]);
    await setInDirectory("UPDATE people SET removed = 1 WHERE id = ?", [removed.id]);
    const current = await tokenFor(renewed.id, 2);
    const ofRemoved = await tokenFor(removed.id, 1);

    for (const route of PERSON_ROUTES) {
      const path = `/w/${workspace}/v1/${route}`;
      const nobody = await answer(path);
      const answers = [await answer(path, `Person ${earlier}`), await answer(path, `Person ${ofRemoved}`)];
      const signedIn = await answer(path, `Person ${current}`);

      expect({ route, answers }).toEqual({ route, answers: [nobody, nobody] });
      // The route reads a person at all: the current token gets past the caller to the empty body.
      expect({ route, nobody: nobody.body }).toEqual({ route, nobody: { error: { code: "caller_unidentified" } } });
      expect({ route, status: signedIn.status }).toEqual({ route, status: 400 });
    }
  });

  it("gives a person no standing to start a topology: their first apply of a name is refused", async () => {
    const workspace = "people-no-start";
    await openedBy(workspace);
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });

    const applied = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "apply-other",
      topology: "another",
      baseVersion: 0,
      document: { ...TEAM, topology: "another" },
    });

    expect(applied).toEqual({ status: 403, body: { error: { code: "topology_not_owner" } } });
  });

  it("is answered 503 host_unavailable while the directory cannot answer, and the owner still is served", async () => {
    const workspace = "people-directory-down";
    await openedBy(workspace);
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });
    await giveDirectory(workspace, () =>
      Promise.reject(
        Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }),
      ),
    );

    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = await exports.default.fetch(
      request(`/w/${workspace}/v1/list_positions`, `Person ${await tokenFor(person.id, 1)}`, {
        topology: "build",
        after: 0,
      }),
    );
    const owner = await answer(
      `/w/${workspace}/v1/list_positions`,
      `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`,
      {
        topology: "build",
        after: 0,
      },
    );

    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("1");
    // A reset is something the platform did, which the host answered as it should: never a fault line.
    expect(error).not.toHaveBeenCalled();
    expect(info.mock.calls.map((call) => String(call[0]))).toEqual([
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person token's request; asking it once more",
      "Politburo: a notice from the workspace object: the deployment's directory could not answer a person token's request",
    ]);
    expect(await down.json()).toEqual({ error: { code: "host_unavailable" } });
    expect(owner.status).toBe(200);
  });

  it("is served once a second stub answers after one reset of the directory", async () => {
    const workspace = "people-directory-reset-once";
    await openedBy(workspace);
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });
    let tries = 0;
    await giveDirectory(workspace, (id) => {
      tries += 1;
      return tries === 1
        ? Promise.reject(
            Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }),
          )
        : Promise.resolve(id === person.id ? { generation: 1, removed: false } : undefined);
    });

    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const served = await exports.default.fetch(
      request(`/w/${workspace}/v1/list_positions`, `Person ${await tokenFor(person.id, 1)}`, {
        topology: "build",
        after: 0,
      }),
    );

    // The first reset leaves a line, though the second try answered.
    expect(info.mock.calls.map((call) => String(call[0]))).toEqual([
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person token's request; asking it once more",
    ]);
    expect(error).not.toHaveBeenCalled();
    // A person, read as one, who holds no role there: not nobody, and not the 503.
    expect({ status: served.status, body: await served.json() }).toEqual({
      status: 403,
      body: { error: { code: "position_list_not_owner" } },
    });
    expect(tries).toBe(2);
  });

  it("is answered 500 for an error from the directory the platform does not mark, which asking again would meet again", async () => {
    const workspace = "people-directory-fault";
    await openedBy(workspace);
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });
    await giveDirectory(workspace, () =>
      Promise.reject(new Error("The directory's schema step 1 differs from the step recorded")),
    );

    const fault = await exports.default.fetch(
      request(`/w/${workspace}/v1/list_positions`, `Person ${await tokenFor(person.id, 1)}`, {
        topology: "build",
        after: 0,
      }),
    );

    expect(fault.status).toBe(500);
    expect(await fault.json()).toEqual({ error: { code: "fault" } });
  });

  it("never reaches the directory for a workspace not yet opened, which answers it route_unknown", async () => {
    const workspace = "people-unopened";
    const asked: string[] = [];
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });
    await giveDirectory(workspace, async (id) => {
      asked.push(id);
      return { generation: 1, removed: false };
    });

    const unopened = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(unopened).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    expect(asked).toEqual([]);
  });
});
