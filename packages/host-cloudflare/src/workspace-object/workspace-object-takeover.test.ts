import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DirectoryUnavailable } from "../deployment-identity/deployment-identity.ts";
import { DIRECTORY_NAME, type DirectoryObject } from "../directory-object/directory-object.ts";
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
