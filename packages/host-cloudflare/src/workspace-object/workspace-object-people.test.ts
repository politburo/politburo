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

type GivenDirectory = {
  readonly workspace?: (name: string) => Promise<unknown>;
  readonly noteWorkspace?: (name: string) => Promise<unknown>;
  readonly noteOpened?: (name: string) => Promise<unknown>;
};

// Gives the workspace's object a directory of the test's own: one whose every
// call fails, or one that counts the calls made to it. What it is not given
// it asks of the deployment's own directory.
function giveDirectory(
  workspace: string,
  person: (id: string) => Promise<unknown>,
  given: GivenDirectory = {},
): Promise<void> {
  const stub = {
    person,
    workspace: given.workspace ?? ((name: string) => directory().workspace(name)),
    noteWorkspace: given.noteWorkspace ?? ((name: string) => directory().noteWorkspace(name)),
    noteOpened: given.noteOpened ?? ((name: string) => directory().noteOpened(name)),
  };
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

// The note of each workspace a person's request reaches (#420 part 3b),
// written after the core's 200 on the routes a role is bound or a topology
// started through, so removal can find every workspace it must look in.
describe("the directory's note of a workspace", () => {
  const owner = () => `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
  const resetError = () =>
    Promise.reject(Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }));

  function forgetNote(workspace: string): Promise<void> {
    return setInDirectory("DELETE FROM workspaces WHERE name = ?", [workspace]);
  }

  function binding(commandId: string, person: string) {
    return { commandId, topology: "build", person, role: "owner" };
  }

  function eventCount(workspace: string): Promise<number> {
    return runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance: WorkspaceObject) => {
      const [row] = await instance.storage.transaction((tx) => tx.query("SELECT count(*) AS n FROM events", []));
      return Number(row?.n);
    });
  }

  it("notes a workspace opened at the owner's first apply, and before a bind or unbind, but at no other route", async () => {
    const workspace = "note-routes";
    await openedBy(workspace);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });

    await forgetNote(workspace);
    const listed = await answer(`/w/${workspace}/v1/list_positions`, owner(), { topology: "build", after: 0 });
    expect(listed.status).toBe(200);
    expect(await directory().workspace(workspace)).toBeUndefined();

    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    expect((await answer(`/w/${workspace}/v1/bind_role`, owner(), binding("bind", ben.id))).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: false });

    await forgetNote(workspace);
    expect((await answer(`/w/${workspace}/v1/unbind_role`, owner(), binding("unbind", ben.id))).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: false });
  });

  it("leaves the note but no opened mark for a refused bind or a refused apply", async () => {
    const workspace = "note-refused";
    await openedBy(workspace);
    await forgetNote(workspace);

    const bind = await answer(`/w/${workspace}/v1/bind_role`, owner(), {
      ...binding("bind", "p-anyone"),
      topology: "never",
    });
    expect(bind.status).not.toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: false });

    await forgetNote(workspace);
    const apply = await answer(`/w/${workspace}/v1/apply_topology`, owner(), {
      commandId: "apply-stale",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });
    expect(apply.status).not.toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: false });
    // A name nobody opened: the owner's call opens it, and the bind it makes there can reach no topology.
    const never = await answer("/w/note-never/v1/bind_role", owner(), binding("bind-never", "p-anyone"));
    expect(never.status).not.toBe(200);
    expect(await directory().workspace("note-never")).toBeUndefined();
  });

  it("leaves the note of a bind whose directory fails once the core has read it", async () => {
    const workspace = "note-lost";
    await openedBy(workspace);
    await forgetNote(workspace);
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    // The core reads the owner's standing from the directory; once it has, every note fails.
    let read = false;
    await giveDirectory(workspace, (id) => directory().person(id), {
      workspace: (name) => {
        read = true;
        return directory().workspace(name);
      },
      noteWorkspace: (name) => (read ? resetError() : directory().noteWorkspace(name)),
    });
    vi.spyOn(console, "info").mockImplementation(() => {});

    expect((await answer(`/w/${workspace}/v1/bind_role`, owner(), binding("bind", ben.id))).status).toBe(200);
    expect(read).toBe(true);
    expect(await directory().workspace(workspace)).toEqual({ opened: false });
  });

  it("makes the owner's bind wait while the directory is down, and stores nothing in the workspace", async () => {
    const workspace = "note-bind-down";
    await openedBy(workspace);
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    const before = await eventCount(workspace);
    await giveDirectory(workspace, resetError, { workspace: resetError, noteWorkspace: resetError });
    vi.spyOn(console, "info").mockImplementation(() => {});

    const down = await exports.default.fetch(request(`/w/${workspace}/v1/bind_role`, owner(), binding("bind", ben.id)));

    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: { code: "host_unavailable" } });
    expect(await eventCount(workspace)).toBe(before);
  });

  it("makes a bind or an unbind wait when its note alone cannot be written, and stores nothing", async () => {
    const workspace = "note-unwritten";
    await openedBy(workspace);
    await forgetNote(workspace);
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    const before = await eventCount(workspace);
    await giveDirectory(workspace, (id) => directory().person(id), { noteWorkspace: resetError });
    vi.spyOn(console, "info").mockImplementation(() => {});

    for (const route of ["bind_role", "unbind_role"]) {
      expect(await answer(`/w/${workspace}/v1/${route}`, owner(), binding(route, ben.id))).toEqual({
        status: 503,
        body: { error: { code: "host_unavailable" } },
      });
    }
    expect(await eventCount(workspace)).toBe(before);
    expect(await directory().workspace(workspace)).toBeUndefined();
  });

  it("answers the owner's apply to a topology that exists while the directory is down, and notes the workspace at the next apply", async () => {
    const workspace = "note-apply-down";
    await openedBy(workspace);
    await forgetNote(workspace);
    await giveDirectory(workspace, resetError, {
      workspace: resetError,
      noteWorkspace: resetError,
      noteOpened: resetError,
    });
    const again = (commandId: string, baseVersion: number) =>
      answer(`/w/${workspace}/v1/apply_topology`, owner(), {
        commandId,
        topology: "build",
        baseVersion,
        document: { ...TEAM, teams: { payments: { lead: { role: "lead" }, second: { role: "lead" } } } },
      });

    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    expect((await again("apply-down", 1)).status).toBe(200);
    expect(await directory().workspace(workspace)).toBeUndefined();
    expect(info.mock.calls.map((call) => String(call[0]))).toEqual([
      "Politburo: a notice from the workspace object: the deployment's directory could not note this workspace before an apply; the next apply, bind or unbind notes it",
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person token's request; asking it once more",
      "Politburo: a notice from the workspace object: the deployment's directory could not mark this workspace opened; the next apply answered 200 marks it",
    ]);

    await giveDirectory(workspace, (id) => directory().person(id));
    expect((await again("apply-up", 2)).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
  });

  it("refuses the owner's first apply in a workspace as a wait while the directory is down, and notes nothing", async () => {
    const workspace = "note-first-down";
    await openedBy("note-first-down-other");
    await giveDirectory(workspace, resetError, {
      workspace: resetError,
      noteWorkspace: resetError,
      noteOpened: resetError,
    });
    vi.spyOn(console, "info").mockImplementation(() => {});

    const first = await answer(`/w/${workspace}/v1/apply_topology`, owner(), {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(first).toEqual({ status: 503, body: { error: { code: "topology_start_unknown" } } });
    expect(await directory().workspace(workspace)).toBeUndefined();
  });
});
