import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type OperationName,
  PERSON_WORKSPACES_MAX,
  replyRequest,
  Secret,
} from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAIM_HOLDS_MS,
  DIRECTORY_NAME,
  type DirectoryObject,
  type FirstApply,
  type NotedTopology,
} from "../directory-object/directory-object.ts";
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
  export_topology: "takes_person",
  plan_topology: "takes_person",
  issue_enrolment_code: "takes_person",
  issue_role_invite: "takes_person",
  issue_standing_invite: "takes_person",
  list_standing_invites: "takes_person",
  revoke_standing_invite: "takes_person",
  report_in: "takes_no_person",
  bind_role: "takes_person",
  unbind_role: "takes_person",
  send: "takes_person",
  reply: "takes_person",
  receive: "takes_person",
  fetch: "takes_person",
  fetch_return: "takes_person",
  list_returns: "takes_person",
  fetch_sent: "takes_person",
  list_sent: "takes_no_person",
  list_unacked: "takes_no_person",
  ack_receipt: "takes_person",
  ack_processing: "takes_person",
  issue_mailbox_token: "takes_no_person",
  heartbeat: "takes_no_person",
  fetch_charter: "takes_no_person",
  list_positions: "takes_person",
  hand_over: "takes_no_person",
  end_drain: "takes_person",
  end_session: "takes_person",
  // The deployment owner's rule reads a person, but serves the owner token
  // alone: a person token, even a current one, is refused (#455, part 2).
  close_workspace: "takes_no_person",
  open_workspace: "takes_no_person",
  workspace_positions: "takes_no_person",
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

const OWNER = `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
const ROUTE_UNKNOWN = { status: 404, body: { error: { code: "route_unknown" } } };

/** The owner role of topology `build`, for `person`. */
function roleFor(person: string) {
  return { commandId: `role-${person}`, topology: "build", person, role: "owner" };
}

/** The workspace's tables, the platform's own, named `_cf_`, aside. */
function tablesOf(workspace: string): Promise<readonly unknown[]> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) =>
    instance.storage.transaction((tx) =>
      tx.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'", []),
    ),
  );
}

function setInDirectory(statement: string, params: readonly (string | number)[]): Promise<void> {
  return runInDurableObject(directory(), (instance: DirectoryObject) =>
    instance.storage.transaction((tx) => tx.exec(statement, params)),
  );
}

type GivenDirectory = {
  readonly workspace?: (name: string) => Promise<unknown>;
  readonly noteWorkspace?: (name: string, topology: NotedTopology) => Promise<unknown>;
  readonly noteOpened?: (name: string, first?: FirstApply) => Promise<unknown>;
  readonly claimWorkspace?: (given: Parameters<DirectoryObject["claimWorkspace"]>[0]) => Promise<unknown>;
  readonly releaseClaim?: (given: Parameters<DirectoryObject["releaseClaim"]>[0]) => Promise<unknown>;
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
    noteWorkspace:
      given.noteWorkspace ?? ((name: string, topology: NotedTopology) => directory().noteWorkspace(name, topology)),
    noteOpened: given.noteOpened ?? ((name: string, first?: FirstApply) => directory().noteOpened(name, first)),
    claimWorkspace:
      given.claimWorkspace ??
      ((claim: Parameters<DirectoryObject["claimWorkspace"]>[0]) => directory().claimWorkspace(claim)),
    releaseClaim:
      given.releaseClaim ??
      ((claim: Parameters<DirectoryObject["releaseClaim"]>[0]) => directory().releaseClaim(claim)),
  };
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) => {
    Object.defineProperty(instance, "env", {
      value: { ...env, DIRECTORY: { idFromName: () => DIRECTORY_NAME, get: () => stub } },
    });
  });
}

// A directory that counts every call made to it and answers none, as one that is down.
async function countingDown(workspace: string): Promise<{ readonly calls: string[] }> {
  const calls: string[] = [];
  const down = (what: string) => () => {
    calls.push(what);
    return Promise.reject(
      Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }),
    );
  };
  await giveDirectory(workspace, down("person"), {
    workspace: down("workspace"),
    noteWorkspace: down("noteWorkspace"),
    noteOpened: down("noteOpened"),
    claimWorkspace: down("claimWorkspace"),
    releaseClaim: down("releaseClaim"),
  });
  return { calls };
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
    // A role here, so the current token is served and not answered as a person who holds none (#420 part 3c).
    expect((await answer(`/w/${workspace}/v1/bind_role`, OWNER, roleFor(renewed.id))).status).toBe(200);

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
    expect((await answer(`/w/${workspace}/v1/bind_role`, OWNER, roleFor(person.id))).status).toBe(200);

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
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person's request; asking it once more",
      "Politburo: a notice from the workspace object: the deployment's directory could not answer a person's request",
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
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person's request; asking it once more",
    ]);
    expect(error).not.toHaveBeenCalled();
    // A person, read as one, who holds no role there: answered as a route unknown there (#420 part 3c), so
    // not nobody, whose answer is 401, and not the 503.
    expect({ status: served.status, body: await served.json() }).toEqual(ROUTE_UNKNOWN);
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

  it("answers route_unknown to a person allowed no workspace who applies where nothing is applied, and writes nothing (#470 part 5)", async () => {
    const workspace = "people-unopened";
    const asked: string[] = [];
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });
    await giveDirectory(workspace, async (id) => {
      asked.push(id);
      return directory().person(id);
    });

    const unopened = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(unopened).toEqual({ status: 404, body: { error: { code: "route_unknown" } } });
    // The claim asked whom the token names, and the directory refused it.
    expect(asked).toEqual([person.id]);
    expect(await tablesOf(workspace)).toEqual([]);
    expect(await directory().workspace(workspace)).toBeUndefined();
  });

  it("lets a person allowed workspaces, at the bound, make one by applying where nothing is applied, as its maker, while a plan there is still unknown (#470 part 5)", async () => {
    const workspace = "people-allowed-makes";
    const person = await directory().addPerson({
      name: "Alma",
      workspaces: PERSON_WORKSPACES_MAX,
      raisesLimits: "yes",
    });
    const asAlma = `Person ${await tokenFor(person.id, 1)}`;
    const document = { ...TEAM, topology: "alma" };

    const planned = await answer(`/w/${workspace}/v1/plan_topology`, asAlma, {
      topology: "alma",
      baseVersion: 0,
      document,
    });
    const applied = await answer(`/w/${workspace}/v1/apply_topology`, asAlma, {
      commandId: "alma-apply",
      topology: "alma",
      baseVersion: 0,
      document,
    });

    expect(planned).toEqual(ROUTE_UNKNOWN);
    expect(applied.status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ maker: person.id, opened: true });
  });

  it("refuses a person's apply in a second name once their one workspace is made, and the same name again goes on (#470 part 5)", async () => {
    const person = await directory().addPerson({ name: "Una", workspaces: 1 });
    const asUna = `Person ${await tokenFor(person.id, 1)}`;
    const applyIn = (workspace: string, commandId: string) =>
      answer(`/w/${workspace}/v1/apply_topology`, asUna, {
        commandId,
        topology: "una",
        baseVersion: 0,
        document: { ...TEAM, topology: "una" },
      });

    const first = await applyIn("people-una-first", "una-first");
    const second = await applyIn("people-una-second", "una-second");
    const again = await applyIn("people-una-first", "una-first");

    expect(first.status).toBe(200);
    expect(second).toEqual({ status: 403, body: { error: { code: "workspace_allowance_reached" } } });
    expect(await tablesOf("people-una-second")).toEqual([]);
    expect(await directory().workspace("people-una-second")).toBeUndefined();
    // The retry of the first apply, whose answer a client may have lost, is
    // its stored answer: the name is theirs, so it is not counted again.
    expect(again).toEqual(first);
  });

  it("refuses another person's apply in a name someone holds, and gives it to them once the claim lapses (#470 part 5)", async () => {
    const workspace = "people-held-name";
    const holder = await directory().addPerson({ name: "Hal", workspaces: 2 });
    const other = await directory().addPerson({ name: "Ora", workspaces: 2 });
    const asOther = `Person ${await tokenFor(other.id, 1)}`;
    const body = (commandId: string, document: unknown) => ({ commandId, topology: "hal", baseVersion: 0, document });

    // Held, with the apply the claim was made for still to come: a claim
    // made a moment ago, which the test writes as the directory would.
    const now = Date.now();
    await setInDirectory(
      "INSERT INTO workspaces (name, maker, opened, claim_id, claimed_at, released) VALUES (?, ?, 0, 'held', ?, 0)",
      [workspace, holder.id, now],
    );
    const taken = await answer(
      `/w/${workspace}/v1/apply_topology`,
      asOther,
      body("ora-1", { ...TEAM, topology: "hal" }),
    );
    expect(taken).toEqual({ status: 409, body: { error: { code: "workspace_name_taken" } } });

    // At the bound, ten minutes old, it has lapsed and the name is the other's.
    await setInDirectory("UPDATE workspaces SET claimed_at = ? WHERE name = ?", [now - CLAIM_HOLDS_MS, workspace]);
    const lapsed = await answer(
      `/w/${workspace}/v1/apply_topology`,
      asOther,
      body("ora-2", { ...TEAM, topology: "hal" }),
    );
    expect(lapsed.status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ maker: other.id, opened: true });
  });

  it("answers a person allowed workspaces, with no role there, that the name of a live workspace is taken, and a person allowed none as before (#470 part 5)", async () => {
    const workspace = "people-live-name";
    await openedBy(workspace);
    const allowed = await directory().addPerson({ name: "Tam", workspaces: 3 });
    const none = await directory().addPerson({ name: "Noa", workspaces: 0 });
    const body = (commandId: string) => ({
      commandId,
      topology: "tam",
      baseVersion: 0,
      document: { ...TEAM, topology: "tam" },
    });

    const taken = await answer(
      `/w/${workspace}/v1/apply_topology`,
      `Person ${await tokenFor(allowed.id, 1)}`,
      body("tam-1"),
    );
    const unknown = await answer(
      `/w/${workspace}/v1/apply_topology`,
      `Person ${await tokenFor(none.id, 1)}`,
      body("noa-1"),
    );

    expect(taken).toEqual({ status: 409, body: { error: { code: "workspace_name_taken" } } });
    expect(unknown).toEqual(ROUTE_UNKNOWN);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
  });

  it("notes the owner's first apply as the owner's where a person's claim of the name came after the owner's standing was read (#470 part 5)", async () => {
    const workspace = "people-owner-over-claim";
    const holder = await directory().addPerson({ name: "Cleo", workspaces: 1 });
    // The person's claim, written while the owner's apply was deciding: the
    // owner's standing read the name before it, as no one's.
    await setInDirectory(
      "INSERT INTO workspaces (name, maker, opened, claim_id, claimed_at, released) VALUES (?, ?, 0, 'racing', ?, 0)",
      [workspace, holder.id, Date.now()],
    );
    await giveDirectory(workspace, (id) => directory().person(id), { workspace: () => Promise.resolve(undefined) });

    const applied = await answer(`/w/${workspace}/v1/apply_topology`, OWNER, {
      commandId: "owner-over-claim",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(applied.status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
  });

  it("closes a person's first workspace where they were removed while its apply decided (#470 part 5)", async () => {
    const workspace = "people-removed-meanwhile";
    const person = await directory().addPerson({ name: "Remy", workspaces: 1 });
    const asRemy = `Person ${await tokenFor(person.id, 1)}`;
    // The removal marks them removed after the core identified them, and
    // asked this workspace before its topology was there, so moved nothing.
    await giveDirectory(workspace, (id) => directory().person(id), {
      noteOpened: async (name, first) => {
        await setInDirectory("UPDATE people SET removed = 1 WHERE id = ?", [person.id]);
        return directory().noteOpened(name, first);
      },
    });

    const applied = await answer(`/w/${workspace}/v1/apply_topology`, asRemy, {
      commandId: "remy-apply",
      topology: "remy",
      baseVersion: 0,
      document: { ...TEAM, topology: "remy" },
    });

    expect(applied.status).toBe(200);
    const closed = await runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) => tx.query("SELECT payload FROM events WHERE type = 'WorkspaceClosed'", [])),
    );
    expect(closed).toEqual([{ payload: JSON.stringify({ closedBy: { kind: "control_plane" } }) }]);
  });

  it("does not note a person's first apply with the owner's rules, since their claim wrote the row (#470 part 5)", async () => {
    const workspace = "people-no-owner-note";
    const person = await directory().addPerson({ name: "Nel", workspaces: 1 });
    const notes: NotedTopology[] = [];
    await giveDirectory(workspace, (id) => directory().person(id), {
      noteWorkspace: (name, topology) => {
        notes.push(topology);
        return directory().noteWorkspace(name, topology);
      },
    });

    const applied = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "nel-apply",
      topology: "nel",
      baseVersion: 0,
      document: { ...TEAM, topology: "nel" },
    });

    expect(applied.status).toBe(200);
    expect(notes).toEqual([]);
    expect(await directory().workspace(workspace)).toEqual({ maker: person.id, opened: true });
  });

  it("releases a person's claim where the directory fails after it and nothing was applied, so the name does not count (#470 part 5)", async () => {
    const workspace = "people-claim-then-down";
    const person = await directory().addPerson({ name: "Ola", workspaces: 1 });
    const failing = () =>
      Promise.reject(
        Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }),
      );
    await giveDirectory(workspace, (id) => directory().person(id), { workspace: failing });
    vi.spyOn(console, "info").mockImplementation(() => {});

    const down = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "ola-apply",
      topology: "ola",
      baseVersion: 0,
      document: { ...TEAM, topology: "ola" },
    });

    expect(down).toEqual({ status: 503, body: { error: { code: "host_unavailable" } } });
    // Released, the claim no longer holds the one place they are allowed.
    expect(
      await directory().claimWorkspace({
        name: "people-claim-elsewhere",
        person: person.id,
        claimId: "elsewhere",
        topology: "none",
        now: Date.now(),
      }),
    ).toEqual({ kind: "claimed" });
  });

  it("keeps a person's claim where a call throws after their topology landed, so the name still counts (#470 part 5)", async () => {
    const workspace = "people-claim-landed-then-throws";
    const person = await directory().addPerson({ name: "Pia", workspaces: 1 });
    const failing = () =>
      Promise.reject(
        Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }),
      );
    await giveDirectory(workspace, (id) => directory().person(id), { noteOpened: failing });
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The notice of the opened mark it cannot write stands for any throw
    // once the topology is applied: none of this object's own steps there
    // throws, so the logger is made to.
    vi.spyOn(console, "info").mockImplementation((line: unknown) => {
      if (typeof line === "string" && line.includes("could not mark this workspace opened")) {
        throw new Error("the log line could not be written");
      }
    });

    const thrown = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "pia-apply",
      topology: "pia",
      baseVersion: 0,
      document: { ...TEAM, topology: "pia" },
    });

    expect(thrown.status).toBe(500);
    // Kept, the claim still holds the one place they are allowed.
    expect(
      await directory().claimWorkspace({
        name: "people-claim-landed-elsewhere",
        person: person.id,
        claimId: "elsewhere",
        topology: "none",
        now: Date.now(),
      }),
    ).toEqual({ kind: "refused", code: "allowance_reached" });
  });

  it("answers a person's apply where nothing is applied 503 host_unavailable while the directory cannot answer, writing nothing (#470 part 5)", async () => {
    const workspace = "people-claim-down";
    const person = await directory().addPerson({ name: "Dot", workspaces: 1 });
    const { calls } = await countingDown(workspace);

    const down = await answer(`/w/${workspace}/v1/apply_topology`, `Person ${await tokenFor(person.id, 1)}`, {
      commandId: "dot-apply",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(down).toEqual({ status: 503, body: { error: { code: "host_unavailable" } } });
    // Asked once and once more after the reset, and never further.
    expect(calls).toEqual(["person", "person"]);
    expect(await tablesOf(workspace)).toEqual([]);
    expect(await directory().workspace(workspace)).toBeUndefined();
  });

  it("answers a person allowed workspaces who holds no role the same from a workspace that exists as from a name nobody opened, but for an apply (#470 part 4)", async () => {
    // A standing to make workspaces lets the core answer a person as known,
    // which, given in every workspace, would tell them which ones exist: it
    // is given only where their claim holds the name (part 5). An apply
    // claims the name, so it alone tells a name taken from one that is not.
    const existing = "people-allowed-existing";
    const unopened = "people-allowed-unopened";
    await openedBy(existing);
    const person = await directory().addPerson({ name: "Ada", workspaces: 3, raisesLimits: "yes" });
    const asAda = `Person ${await tokenFor(person.id, 1)}`;
    const document = { ...TEAM, topology: "ada" };
    const routes: readonly (readonly [string, unknown])[] = [
      ["plan_topology", { topology: "ada", baseVersion: 0, document }],
      ["list_positions", {}],
      ["bind_role", { commandId: "ada-bind", topology: "build", person: person.id, role: "owner" }],
    ];
    const answersIn = async (workspace: string) => {
      const answers = [];
      for (const [route, body] of routes) answers.push(await answer(`/w/${workspace}/v1/${route}`, asAda, body));
      return answers;
    };

    const there = await answersIn(existing);
    const nowhere = await answersIn(unopened);

    expect(there).toEqual(nowhere);
    expect(there).toEqual([ROUTE_UNKNOWN, ROUTE_UNKNOWN, ROUTE_UNKNOWN]);
  });

  it("releases a claim whose apply the core refused, so it does not count against its maker (#470 part 5)", async () => {
    const person = await directory().addPerson({ name: "Rae", workspaces: 1 });
    const asRae = `Person ${await tokenFor(person.id, 1)}`;
    const released: unknown[] = [];
    await giveDirectory("people-rae-refused", (id) => directory().person(id), {
      releaseClaim: async (claim) => {
        released.push(claim.name);
        return directory().releaseClaim(claim);
      },
    });

    // A file the core refuses: its version is not the one a first apply has.
    const refused = await answer(`/w/people-rae-refused/v1/apply_topology`, asRae, {
      commandId: "rae-refused",
      topology: "build",
      baseVersion: 7,
      document: TEAM,
    });
    const made = await answer(`/w/people-rae-made/v1/apply_topology`, asRae, {
      commandId: "rae-made",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(refused.status).not.toBe(200);
    expect(released).toEqual(["people-rae-refused"]);
    expect(made.status).toBe(200);
  });

  it("answers route_unknown to all but the owner's apply where no topology is applied, the owner's list too, and leaves no table", async () => {
    const workspace = "people-unopened-owner";
    const { calls } = await countingDown(workspace);
    const person = await directory().addPerson({ name: "Alice", workspaces: 0 });
    const list = { topology: "build", after: 0 };

    const answers = [
      await answer(`/w/${workspace}/v1/list_positions`, OWNER, list),
      await answer(`/w/${workspace}/v1/bind_role`, OWNER, roleFor(person.id)),
      await answer(`/w/${workspace}/v1/list_positions`, `Person ${await tokenFor(person.id, 1)}`, list),
    ];

    expect(answers).toEqual([ROUTE_UNKNOWN, ROUTE_UNKNOWN, ROUTE_UNKNOWN]);
    // The question was read only: nobody's call made the workspace's schema.
    expect(await tablesOf(workspace)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("serves the owner's other routes where a topology is applied without asking the directory, which may be down", async () => {
    const workspace = "people-applied-down";
    await openedBy(workspace);
    // A workspace applied to before the directory marked workspaces opened: the mark reads 0.
    await setInDirectory("UPDATE workspaces SET opened = 0 WHERE name = ?", [workspace]);
    const { calls } = await countingDown(workspace);

    const listed = await answer(`/w/${workspace}/v1/list_positions`, OWNER, { topology: "build", after: 0 });

    expect(listed.status).toBe(200);
    expect(calls).toEqual([]);
    // The next bind notes that a topology is applied, which marks the workspace opened.
    await giveDirectory(workspace, (id) => directory().person(id));
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    expect((await answer(`/w/${workspace}/v1/bind_role`, OWNER, roleFor(ben.id))).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
  });

  it("is opened by the owner's first call of any route, as before, in a deployment with no directory", async () => {
    const workspace = "people-no-directory";
    await runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) => {
      Object.defineProperty(instance, "env", { value: { ...env, DIRECTORY: undefined } });
    });

    expect(await answer(`/w/${workspace}/v1/apply_topology`)).toEqual(ROUTE_UNKNOWN);
    expect(await tablesOf(workspace)).toEqual([]);
    // The core answers: no topology of the name is there, so its list is not one the owner holds.
    expect(await answer(`/w/${workspace}/v1/list_positions`, OWNER, { topology: "build", after: 0 })).toEqual({
      status: 403,
      body: { error: { code: "position_list_not_owner" } },
    });
    expect(await tablesOf(workspace)).not.toEqual([]);
    expect(await answer(`/w/${workspace}/v1/apply_topology`)).toEqual({
      status: 401,
      body: { error: { code: "caller_unidentified" } },
    });
  });

  it("is not closed, opened or listed into being by the owner, so a mistyped name closes nothing (#455)", async () => {
    const workspace = "people-no-directory-closing";
    await runInDurableObject(env.WORKSPACE.getByName(workspace), (instance: WorkspaceObject) => {
      Object.defineProperty(instance, "env", { value: { ...env, DIRECTORY: undefined } });
    });

    expect(await answer(`/w/${workspace}/v1/close_workspace`, OWNER, { commandId: "close" })).toEqual(ROUTE_UNKNOWN);
    expect(await answer(`/w/${workspace}/v1/open_workspace`, OWNER, { commandId: "open" })).toEqual(ROUTE_UNKNOWN);
    expect(await answer(`/w/${workspace}/v1/workspace_positions`, OWNER, { after: 0 })).toEqual(ROUTE_UNKNOWN);
    expect(await tablesOf(workspace)).toEqual([]);
  });
});

// The note of each workspace a role may be bound in (#420 part 3b), written
// by identity once it knows the caller is the owner or a person the directory
// holds, before the core decides, on the routes a role is bound or a topology
// started through, so removal can find every workspace it must look in.
describe("the directory's note of a workspace", () => {
  const owner = () => `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
  const resetError = () =>
    Promise.reject(Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }));

  async function forgetNote(workspace: string): Promise<void> {
    // Deliver any pending report before simulating the missing note, so
    // only the route under test can restore it. Keep foreign keys enabled.
    await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace));
    await runInDurableObject(directory(), (instance: DirectoryObject) =>
      instance.storage.transaction(async (tx) => {
        await tx.exec("DELETE FROM inbox_membership WHERE workspace = ?", [workspace]);
        await tx.exec("DELETE FROM inbox_report WHERE workspace = ?", [workspace]);
        await tx.exec("DELETE FROM workspaces WHERE name = ?", [workspace]);
      }),
    );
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

    // A topology is applied there, so the note of a bind or an unbind marks the workspace opened (#420 part 3c).
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    expect((await answer(`/w/${workspace}/v1/bind_role`, owner(), binding("bind", ben.id))).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });

    await forgetNote(workspace);
    expect((await answer(`/w/${workspace}/v1/unbind_role`, owner(), binding("unbind", ben.id))).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
  });

  it("notes a refused bind or apply, marked opened only where a topology is applied, and never a bind where none is", async () => {
    const workspace = "note-refused";
    await openedBy(workspace);
    await forgetNote(workspace);

    const bind = await answer(`/w/${workspace}/v1/bind_role`, owner(), {
      ...binding("bind", "p-anyone"),
      topology: "never",
    });
    expect(bind.status).not.toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });

    await forgetNote(workspace);
    const apply = await answer(`/w/${workspace}/v1/apply_topology`, owner(), {
      commandId: "apply-stale",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });
    expect(apply.status).not.toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });

    // A name where no topology is applied: the owner's first apply the core refuses is noted, and not marked opened.
    const first = await answer("/w/note-never/v1/apply_topology", owner(), {
      commandId: "apply-too-far",
      topology: "build",
      baseVersion: 3,
      document: TEAM,
    });
    expect(first.status).not.toBe(200);
    expect(await directory().workspace("note-never")).toEqual({ opened: false });
    // The owner's bind there is answered as a route unknown before identity, so it is not noted, and binds nothing.
    await forgetNote("note-never");
    expect(await answer("/w/note-never/v1/bind_role", owner(), binding("bind-never", "p-anyone"))).toEqual(
      ROUTE_UNKNOWN,
    );
    expect(await directory().workspace("note-never")).toBeUndefined();
  });

  it("notes a bind's workspace as the last thing it asks the directory before the core answers", async () => {
    const workspace = "note-lost";
    await openedBy(workspace);
    await forgetNote(workspace);
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    // Once the note is written, every question to the directory fails: a bind that asked one after it would wait.
    let noted = false;
    const unlessNoted = <T>(asked: () => Promise<T>): Promise<T> => (noted ? resetError() : asked());
    await giveDirectory(workspace, (id) => unlessNoted(() => directory().person(id)), {
      workspace: (name) => unlessNoted(() => directory().workspace(name)),
      noteWorkspace: async (name, topology) => {
        await directory().noteWorkspace(name, topology);
        noted = true;
      },
    });

    expect((await answer(`/w/${workspace}/v1/bind_role`, owner(), binding("bind", ben.id))).status).toBe(200);
    expect(noted).toBe(true);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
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
      // The owner's standing, then the note, then the opened mark, each asked once more after the first reset;
      // the standing, left unknown, says why.
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person's request; asking it once more",
      "Politburo: a notice from the workspace object: the deployment's directory could not say whether this workspace's maker may raise the limits on sending; an owner's plan or apply that raises one waits, as an apply by an owner who holds no role in that topology waits as topology_start_unknown",
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person's request; asking it once more",
      "Politburo: a notice from the workspace object: the deployment's directory could not note this workspace before an owner's apply; the next apply, bind or unbind notes it",
      "Politburo: a notice from the workspace object: the deployment's directory was cut off during a person's request; asking it once more",
      "Politburo: a notice from the workspace object: the deployment's directory could not mark this workspace opened; the next apply, bind or unbind marks it",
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

  it("reaches the directory not at all for a caller with no credential, a session's token or a person token nobody signed, and answers each as before while it is down", async () => {
    const workspace = "note-strangers";
    await openedBy(workspace);
    const { calls } = await countingDown(workspace);
    const unsigned = await tokenFor("p-0b6d3c1e-7a2f-4e9b-8c5d-1f2e3a4b5c6d", 1);
    const forged = `Person ${unsigned.slice(0, -1)}${unsigned.endsWith("A") ? "B" : "A"}`;
    const strangers = [undefined, "Bearer s1.a-session-token-that-does-not-check", forged];

    for (const route of ["apply_topology", "bind_role", "unbind_role"]) {
      for (const authorization of strangers) {
        const answered = await answer(`/w/${workspace}/v1/${route}`, authorization, binding("stranger", "p-anyone"));
        expect({ route, authorization, status: answered.status }).toEqual({ route, authorization, status: 401 });
      }
      const got = await exports.default.fetch(new Request(`https://politburo.invalid/w/${workspace}/v1/${route}`));
      expect({ route, status: got.status }).toEqual({ route, status: 405 });
    }
    expect(calls).toEqual([]);
  });

  it("notes a workspace opened at the first bind after its first apply was answered without a note", async () => {
    const workspace = "note-overlap";
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });
    // The first apply runs while the directory refuses writes, so neither its note nor its mark is written.
    await giveDirectory(workspace, (id) => directory().person(id), {
      noteWorkspace: resetError,
      noteOpened: resetError,
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    expect(
      (
        await answer(`/w/${workspace}/v1/apply_topology`, owner(), {
          commandId: "apply",
          topology: "build",
          baseVersion: 0,
          document: TEAM,
        })
      ).status,
    ).toBe(200);
    expect(await directory().workspace(workspace)).toBeUndefined();

    await giveDirectory(workspace, (id) => directory().person(id));
    expect((await answer(`/w/${workspace}/v1/bind_role`, owner(), binding("bind", ben.id))).status).toBe(200);
    expect(await directory().workspace(workspace)).toEqual({ opened: true });
  });

  it("answers 500 with a fault line when the note meets an error the platform marks neither way", async () => {
    const workspace = "note-fault";
    await openedBy(workspace);
    await forgetNote(workspace);
    const before = await eventCount(workspace);
    const fault = new Error("The directory's schema step 2 differs from the step recorded");
    await giveDirectory(workspace, (id) => directory().person(id), { noteWorkspace: () => Promise.reject(fault) });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ben = await directory().addPerson({ name: "Ben", workspaces: 0 });

    for (const [route, body] of [
      ["bind_role", binding("bind", ben.id)],
      ["unbind_role", binding("unbind", ben.id)],
      ["apply_topology", { commandId: "apply-fault", topology: "build", baseVersion: 1, document: TEAM }],
    ] as const) {
      expect({ route, status: (await answer(`/w/${workspace}/v1/${route}`, owner(), body)).status }).toEqual({
        route,
        status: 500,
      });
    }
    expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
      "Politburo: a fault in the workspace object",
      "Politburo: a fault in the workspace object",
      "Politburo: a fault in the workspace object",
    ]);
    expect(info).not.toHaveBeenCalled();
    expect(await eventCount(workspace)).toBe(before);
  });

  it("logs a fault when the opened mark meets an error the platform marks neither way, and keeps the apply's 200", async () => {
    const workspace = "note-mark-fault";
    const fault = new Error("The directory's schema step 2 differs from the step recorded");
    await giveDirectory(workspace, (id) => directory().person(id), { noteOpened: () => Promise.reject(fault) });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const applied = await answer(`/w/${workspace}/v1/apply_topology`, owner(), {
      commandId: "apply",
      topology: "build",
      baseVersion: 0,
      document: TEAM,
    });

    expect(applied.status).toBe(200);
    expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
      "Politburo: a fault in the workspace object's opened mark, after an apply answered 200",
    ]);
    expect(info).not.toHaveBeenCalled();
    expect(await directory().workspace(workspace)).toEqual({ opened: false });
  });
});

it("checks actual roles for browser admission and leaves an unused name unopened", async () => {
  const name = "browser-roles";
  const workspace = env.WORKSPACE.getByName(name);
  const person = await directory().addPerson({ name: "Recipient", workspaces: 1 });
  expect(await workspace.admitsViewer(person.id)).toBe(false);
  expect(await tablesOf(name)).toEqual([]);
  await openedBy(name);
  expect(await workspace.admitsViewer(person.id)).toBe(false);
  expect((await answer(`/w/${name}/v1/bind_role`, OWNER, roleFor(person.id))).status).toBe(200);
  await runInDurableObject(workspace, async (instance: WorkspaceObject, state) => {
    const sql = state.storage.sql;
    const versions = () => sql.exec("SELECT * FROM projector_versions WHERE projector = 'message_others'").toArray();
    const before = versions();
    expect(before).toHaveLength(1);
    sql.exec("DELETE FROM projector_versions WHERE projector = 'message_others'");
    expect(versions()).toHaveLength(0);
    expect(await instance.admitsViewer(person.id)).toBe(true);
    expect(versions()).toHaveLength(1);
  });
});

it("only reads a reply outcome in the workspace that recorded it for the viewer", async () => {
  const workspace = "reply-original";
  const other = "reply-other";
  await openedBy(workspace);
  await openedBy(other);
  const input = replyRequest.parse({
    commandId: "answer",
    topology: "build",
    source: "absent",
    to: { kind: "person" },
    kind: "inform",
    body: "Reply",
  });
  const caller = { kind: "person", id: required(env.OWNER_PERSON_ID, "OWNER_PERSON_ID") } as const;
  const request = { workspace, caller, input };
  const unused = "reply-unused";
  expect(await env.WORKSPACE.getByName(unused).replyOutcomeFor({ ...request, workspace: unused })).toBeUndefined();
  expect(await tablesOf(unused)).toEqual([]);
  const original = env.WORKSPACE.getByName(workspace);
  const second = env.WORKSPACE.getByName(other);
  expect(await original.replyOutcomeFor(request)).toEqual({ kind: "unknown" });
  expect((await answer(`/w/${workspace}/v1/reply`, OWNER, input)).body).toMatchObject({
    error: { code: "delivery_unknown" },
  });
  const [first, secondRead, retry] = await Promise.all([
    original.replyOutcomeFor(request),
    original.replyOutcomeFor(request),
    answer(`/w/${workspace}/v1/reply`, OWNER, input),
  ]);
  expect(first).toEqual({ kind: "refused", error: { code: "delivery_unknown" } });
  expect(secondRead).toEqual(first);
  expect(retry.body).toMatchObject({ error: { code: "delivery_unknown" } });
  expect(await second.replyOutcomeFor(request)).toBeUndefined();
  expect(await second.replyOutcomeFor({ ...request, workspace: other })).toEqual({ kind: "unknown" });
  expect(await original.replyOutcomeFor({ ...request, caller: { ...caller, id: "stranger" } })).toBeUndefined();
});

it("scopes a returned session copy to its recipient and widens only within its recorded topology", async () => {
  const workspace = "returned-thread";
  const stub = env.WORKSPACE.getByName(workspace);
  const caller = { kind: "person", id: required(env.OWNER_PERSON_ID, "OWNER_PERSON_ID") } as const;
  async function call(operation: string, body: unknown, authorization = OWNER) {
    const response = await answer(`/w/${workspace}/v1/${operation}`, authorization, body);
    const result = response.body;
    if (response.status !== 200 || !result || typeof result !== "object" || !("result" in result)) {
      throw new Error(`${operation} failed with ${response.status}`);
    }
    return result.result;
  }
  async function apply(topology: string) {
    const applied = appliedTopologyAnswer.parse(
      await call("apply_topology", {
        topology,
        commandId: `apply-${topology}`,
        baseVersion: 0,
        document: { topology, teams: { app: { lead: { role: "lead" } }, press: { editor: { role: "lead" } } } },
      }),
    );
    const lead = applied.positions.find((p) => p.key === "app/lead");
    const editor = applied.positions.find((p) => p.key === "press/editor");
    if (!lead || !editor) throw new Error("Missing test positions");
    return { lead: lead.id, editor: editor.id };
  }
  const { lead, editor } = await apply("build");
  const other = await apply("orders");
  async function join(label: string) {
    const issued = issuedEnrolmentCodeAnswer.parse(
      await call("issue_enrolment_code", {
        commandId: `issue-${label}`,
        topology: "build",
        position: lead,
      }),
    );
    await call("report_in", { commandId: `report-${label}`, code: issued.code }, "");
  }
  await join("first");
  await call("send", {
    commandId: "chosen",
    topology: "build",
    kind: "inform",
    body: "Chosen",
    to: { kind: "session", position: lead, generation: 1 },
  });
  await call("send", {
    commandId: "same",
    topology: "build",
    kind: "inform",
    body: "Same topology",
    to: { kind: "position", position: editor },
  });
  await call("send", {
    commandId: "other",
    topology: "orders",
    kind: "inform",
    body: "Other topology",
    to: { kind: "position", position: other.lead },
  });
  await join("replacement");
  await runDurableObjectAlarm(stub);
  const returned = (await stub.inboxFor({ caller }))?.entries.find(
    (entry) => entry.state === "returned" && entry.body === "Chosen",
  );
  if (!returned) throw new Error("Missing returned session copy");
  const request = { caller, delivery: returned.delivery };
  const narrow = await stub.inboxFor(request);
  expect(narrow?.conversation?.entries.map((entry) => entry.body)).toEqual(["Chosen"]);
  const wide = await stub.inboxFor({ ...request, everything: true });
  expect(wide?.conversation?.entries.map((entry) => entry.body)).toEqual(["Chosen", "Same topology"]);
});
