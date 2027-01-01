import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { appendEvents, commandId, instant, openEventStore, RoleBindings } from "@politburo/core";
import { describe, expect, it, vi } from "vitest";
import { DirectoryUnavailable } from "../deployment-identity/deployment-identity.ts";
import { DIRECTORY_NAME, type DirectoryObject } from "../directory-object/directory-object.ts";
import { membershipReport } from "./membership-report.ts";
import type { WorkspaceObject } from "./workspace-object.ts";

// Given a workspace whose owners the deployment's directory holds or has
// removed, when a removal asks it to take over for the deployment's owner
// (#462 part 4), then what it judges, what it binds, and what it does while
// the directory cannot answer.

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER = `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
const OWNER_ID = required(env.OWNER_PERSON_ID, "OWNER_PERSON_ID");

async function post(workspace: string, operation: string, body: unknown): Promise<number> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: OWNER },
      body: JSON.stringify(body),
    }),
  );
  await response.body?.cancel();
  return response.status;
}

function role(person: string, commandId: string) {
  return { commandId, topology: "build", person, role: "owner" };
}

// Written to the directory's table, once the directory has made it, which
// its first question does.
async function inDirectory(statement: string, params: readonly (string | number)[]): Promise<void> {
  if (env.DIRECTORY === undefined) throw new Error("The test configuration binds DIRECTORY");
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(DIRECTORY_NAME));
  await directory.people();
  await runInDurableObject(directory, (instance: DirectoryObject) =>
    instance.storage.transaction((tx) => tx.exec(statement, params)),
  );
}

// A workspace whose one owner is `person`, whom the directory holds, the
// deployment's owner having bound them and then left.
async function ownedBy(workspace: string, person: string): Promise<void> {
  await inDirectory("INSERT INTO people (id, name, generation, removed, workspaces) VALUES (?, ?, 1, 0, 0)", [
    person,
    person,
  ]);
  expect(
    await post(workspace, "apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM }),
  ).toBe(200);
  expect(await post(workspace, "bind_role", role(person, "bind"))).toBe(200);
  expect(await post(workspace, "unbind_role", role(OWNER_ID, "leave"))).toBe(200);
}

const object = (workspace: string) => env.WORKSPACE.getByName(workspace);

function takesOver(...takeOvers: readonly { topology: string; from: string; reason: string }[]) {
  return { kind: "takes_over", takeOvers };
}

describe("a workspace's takeover (#462 part 4)", () => {
  it("judges none while its owner can sign in, and takes none", async () => {
    await ownedBy("take-none", "p-take-none");

    expect(await object("take-none").previewRemoval({ removing: "p-nobody", maker: "someone_else" })).toEqual(
      takesOver(),
    );
    expect(await object("take-none").remove({ run: "removal-1", maker: "someone_else" })).toEqual(takesOver());
  });

  it("previews the takeover removing its owner would make, and makes none before they are removed", async () => {
    await ownedBy("take-preview", "p-take-preview");

    expect(await object("take-preview").previewRemoval({ removing: "p-take-preview", maker: "someone_else" })).toEqual(
      takesOver({ topology: "build", from: "p-take-preview", reason: "removed" }),
    );
    expect(await object("take-preview").remove({ run: "removal-1", maker: "someone_else" })).toEqual(takesOver());
  });

  it("refuses the deployment's owner leaving where the one left could never sign in", async () => {
    expect(
      await post("take-never", "apply_topology", {
        commandId: "apply",
        topology: "build",
        baseVersion: 0,
        document: TEAM,
      }),
    ).toBe(200);
    expect(await post("take-never", "bind_role", role("p-never-held", "bind"))).toBe(200);

    expect(await post("take-never", "unbind_role", role(OWNER_ID, "leave"))).toBe(409);
  });

  it("once its owner is removed, judges a takeover, makes it, and makes none when run again", async () => {
    await ownedBy("take-removed", "p-take-removed");
    await inDirectory("UPDATE people SET removed = 1 WHERE id = ?", ["p-take-removed"]);
    const takeover = { topology: "build", from: "p-take-removed", reason: "removed" };

    expect(await object("take-removed").previewRemoval({ removing: "p-nobody", maker: "someone_else" })).toEqual(
      takesOver(takeover),
    );
    expect(await object("take-removed").remove({ run: "removal-1", maker: "someone_else" })).toEqual(
      takesOver(takeover),
    );
    expect(await object("take-removed").remove({ run: "removal-2", maker: "someone_else" })).toEqual(takesOver());
    expect(await object("take-removed").previewRemoval({ removing: "p-nobody", maker: "someone_else" })).toEqual(
      takesOver(),
    );
    // The deployment's owner is an owner again, and may leave once more.
    expect(await post("take-removed", "bind_role", role("p-take-removed-2", "bind-2"))).toBe(200);
  });

  it("closes, as the control plane, a workspace its removed owner made, and closes nothing more when run again", async () => {
    await ownedBy("take-close", "p-take-close");
    const closing = { kind: "closes", positionsHeard: 0 };

    expect(await object("take-close").previewRemoval({ removing: "p-take-close", maker: "removed_person" })).toEqual({
      ...closing,
      bindingsLeft: [{ topology: "build", role: "owner", owners: [] }],
    });
    await inDirectory("UPDATE people SET removed = 1 WHERE id = ?", ["p-take-close"]);
    expect(await object("take-close").remove({ run: "removal-1", maker: "removed_person" })).toEqual(closing);
    expect(await object("take-close").remove({ run: "removal-2", maker: "removed_person" })).toEqual(closing);

    const events = await runInDurableObject(object("take-close"), (instance: WorkspaceObject) =>
      instance.storage.transaction((tx) =>
        tx.query("SELECT type, payload FROM events WHERE type IN ('WorkspaceClosed', 'RoleReassigned')", []),
      ),
    );
    expect(events).toEqual([
      { type: "WorkspaceClosed", payload: JSON.stringify({ closedBy: { kind: "control_plane" } }) },
    ]);
  });

  it("judges none, asking nothing, in a workspace where no topology was applied", async () => {
    expect(await object("take-unopened").previewRemoval({ removing: "p-nobody", maker: "someone_else" })).toEqual(
      takesOver(),
    );
    expect(await object("take-unopened").remove({ run: "removal-1", maker: "someone_else" })).toEqual(takesOver());
  });

  it("throws DirectoryUnavailable, making nothing, while the directory cannot answer", async () => {
    await ownedBy("take-down", "p-take-down");
    await inDirectory("UPDATE people SET removed = 1 WHERE id = ?", ["p-take-down"]);
    const down = () =>
      Promise.reject(
        Object.assign(new Error("Durable Object reset because its code was updated."), { retryable: true }),
      );
    const stub = { person: down, workspace: down, noteWorkspace: down, noteOpened: down };

    // Called inside the object: a method that throws over RPC fails the run as an uncaught exception.
    const thrown = await runInDurableObject(object("take-down"), async (instance: WorkspaceObject) => {
      Object.defineProperty(instance, "env", {
        value: { ...env, DIRECTORY: { idFromName: () => DIRECTORY_NAME, get: () => stub } },
      });
      const errors = await Promise.allSettled([
        instance.previewRemoval({ removing: "p-nobody", maker: "someone_else" }),
        instance.remove({ run: "removal-1", maker: "someone_else" }),
      ]);
      return errors.map((each) => each.status === "rejected" && each.reason instanceof DirectoryUnavailable);
    });

    expect(thrown).toEqual([true, true]);
    expect(
      await runInDurableObject(object("take-down"), (instance: WorkspaceObject) =>
        instance.storage.transaction((tx) => tx.query("SELECT 1 FROM events WHERE type = 'RoleReassigned'", [])),
      ),
    ).toEqual([]);
  });
});

describe("private workspace membership report (#634 part 1A)", () => {
  const report = (name: string) => runInDurableObject(object(name), (_instance, state) => membershipReport(state));

  it("distinguishes an absent workspace or object name from an empty event store", async () => {
    const name = "membership-empty";
    const now = instant(10);
    if (!now.ok) throw new Error("Bad example time");
    await runInDurableObject(object(name), async (instance, state) => {
      const tables = () =>
        state.storage.sql.exec("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").toArray();
      const before = tables();
      expect(await membershipReport(state)).toBeUndefined();
      expect(tables()).toEqual(before);
      await openEventStore(instance.storage, { at: now.value });
      expect(await membershipReport(state)).toEqual({ workspace: name, revision: 0, people: [] });
    });
    for (const unnamedOrInvalid of [env.WORKSPACE.get(env.WORKSPACE.newUniqueId()), object("bad!name")]) {
      await runInDurableObject(unnamedOrInvalid, async (instance, state) => {
        await openEventStore(instance.storage, { at: now.value });
        expect(await membershipReport(state)).toBeUndefined();
      });
    }
  });

  it("uses the latest role sequence across topologies even when the distinct people stay the same", async () => {
    const name = "membership-many";
    const apply = async (topology: string) =>
      expect(
        await post(name, "apply_topology", {
          topology,
          commandId: `apply-${topology}`,
          baseVersion: 0,
          document: { ...TEAM, topology },
        }),
      ).toBe(200);
    const check = async (...people: string[]) => {
      const revision = await runInDurableObject(
        object(name),
        (_instance, state) =>
          state.storage.sql
            .exec<{ sequence: number }>(
              "SELECT sequence FROM events WHERE type IN ('RoleBound','RoleUnbound','RoleReassigned') ORDER BY sequence DESC LIMIT 1",
            )
            .one().sequence,
      );
      expect(await report(name)).toEqual({ workspace: name, revision, people: people.sort() });
      return revision;
    };
    await apply("build");
    const first = await check(OWNER_ID);
    await apply("other");
    expect(await check(OWNER_ID)).toBeGreaterThan(first);
    const person = "p-membership";
    const change = async (operation: "bind_role" | "unbind_role", topology: string, role: string) => {
      const body = { person, role, topology, commandId: [operation, topology, role].join("-") };
      expect(await post(name, operation, body)).toBe(200);
    };
    await change("bind_role", "build", "admin");
    const admin = await check(person, OWNER_ID);
    await change("bind_role", "build", "owner");
    expect(await check(person, OWNER_ID)).toBeGreaterThan(admin);
    await change("bind_role", "other", "admin");
    await change("unbind_role", "build", "admin");
    await change("unbind_role", "build", "owner");
    const other = await check(person, OWNER_ID);
    // A second transaction could see different bindings after the revision read.
    await runInDurableObject(object(name), async (_instance, state) => {
      const transaction = vi.spyOn(state.storage, "transaction");
      try {
        expect(await membershipReport(state)).toEqual({
          workspace: name,
          revision: other,
          people: [person, OWNER_ID].sort(),
        });
        expect(transaction).toHaveBeenCalledTimes(1);
      } finally {
        transaction.mockRestore();
      }
    });
    await change("unbind_role", "other", "admin");
    expect(await check(OWNER_ID)).toBeGreaterThan(other);
    const before = await report(name);
    expect(
      await post(name, "apply_topology", {
        topology: "build",
        commandId: "apply-again",
        baseVersion: 1,
        document: { ...TEAM, teams: { ...TEAM.teams, more: { lead: { role: "lead" } } } },
      }),
    ).toBe(200);
    expect(await report(name)).toEqual(before);
  });

  it("replaces a removed owner on takeover and does not consult the directory", async () => {
    const name = "membership-take",
      person = "p-membership-take";
    await ownedBy(name, person);
    const before = await report(name);
    expect(before?.people).toEqual([person]);
    await inDirectory("UPDATE people SET removed = 1 WHERE id = ?", [person]);
    expect(await report(name)).toEqual(before);
    await object(name).remove({ run: "take-membership", maker: "someone_else" });
    const after = await report(name);
    expect(after?.people).toEqual([OWNER_ID]);
    expect(after?.revision).toBeGreaterThan(before?.revision ?? 0);
  });

  it("reads earlier binding versions through the role fold", async () => {
    const name = "membership-old";
    await runInDurableObject(object(name), async (instance) => {
      const time = instant(25),
        command = commandId("legacy");
      if (!time.ok || !command.ok) throw new Error("Bad example");
      await openEventStore(instance.storage, { at: time.value });
      const stream = { kind: RoleBindings.streamKind, id: "original" };
      const actor = { kind: "person" as const, id: "a" };
      const event = { stream, occurredAt: time.value, assertedBy: actor, commandId: command.value, v: 1 };
      const result = await instance.storage.transaction((tx) =>
        appendEvents(tx, {
          stream,
          expectedVersion: 0,
          recordedAt: time.value,
          events: [
            {
              ...event,
              type: "RoleBound",
              assertedBy: { kind: "control_plane" },
              payload: { person: "a", role: "owner", boundBy: { kind: "control_plane" } },
            },
            { ...event, type: "RoleBound", payload: { person: "b", role: "owner", boundBy: actor } },
            { ...event, type: "RoleUnbound", payload: { person: "b", role: "owner", unboundBy: actor } },
          ],
        }),
      );
      expect(result.ok).toBe(true);
    });
    expect(await report(name)).toEqual({ workspace: name, revision: 3, people: ["a"] });
  });
});
