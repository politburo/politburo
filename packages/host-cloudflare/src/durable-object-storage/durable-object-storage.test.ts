import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Storage } from "@politburo/core";
import { describeEventStoreContract } from "@politburo/core/contract/event-store";
import { describeStorageContract } from "@politburo/core/contract/storage";
import { describe, expect, it } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";

/**
 * Storage in a new Durable Object of its own. Each transaction enters the
 * object as its own call, as each request will, and runs on the object's
 * adapter there.
 */
function freshObject(): Storage {
  const stub = newStub();
  return {
    transaction: (work) => runInDurableObject(stub, (instance: WorkspaceObject) => instance.storage.transaction(work)),
  };
}

function newStub(): DurableObjectStub<WorkspaceObject> {
  return env.WORKSPACE.get(env.WORKSPACE.newUniqueId());
}

describeStorageContract("Durable Object", freshObject);
describeEventStoreContract("Durable Object", freshObject);

describe("Durable Object storage: what only this host does", () => {
  // The adapter keeps no queue of its own: it relies on the platform to run a
  // transaction started while another awaits only after that one has ended.
  it("runs a transaction started while another awaits only after that one ends, and keeps its rollback apart", async () => {
    const stub = newStub();

    const [order, rows] = await runInDurableObject(stub, async ({ storage }: WorkspaceObject) => {
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));
      const steps: string[] = [];
      const first = storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["first"]);
        steps.push("first wrote");
        // A real wait, which lets other work run, unlike a resolved promise.
        await new Promise((resolve) => setTimeout(resolve, 10));
        steps.push("first refused");
        throw new Error("decision refused");
      });
      const second = storage.transaction(async (tx) => {
        steps.push("second began");
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["second"]);
      });
      await expect(first).rejects.toThrow("decision refused");
      await second;
      return [steps, await storage.transaction((tx) => tx.query("SELECT id FROM note", []))] as const;
    });

    expect(order).toEqual(["first wrote", "first refused", "second began"]);
    expect(rows).toEqual([{ id: "second" }]);
  });

  it("runs a transaction from another call only after one that awaits ends", async () => {
    const stub = newStub();
    const steps: string[] = [];
    await runInDurableObject(stub, ({ storage }: WorkspaceObject) =>
      storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", [])),
    );

    const first = runInDurableObject(stub, ({ storage }: WorkspaceObject) =>
      storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["first"]);
        steps.push("first wrote");
        await new Promise((resolve) => setTimeout(resolve, 50));
        steps.push("first refused");
        throw new Error("decision refused");
      }),
    );
    // Sent once the first call is inside its transaction, while it awaits. The
    // test polls: a promise the object resolved would carry the object's I/O
    // context, and a call made from it fails as I/O for another object.
    while (!steps.includes("first wrote")) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = runInDurableObject(stub, ({ storage }: WorkspaceObject) =>
      storage.transaction(async (tx) => {
        steps.push("second began");
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["second"]);
        return tx.query("SELECT id FROM note", []);
      }),
    );

    await expect(first).rejects.toThrow("decision refused");
    expect(await second).toEqual([{ id: "second" }]);
    expect(steps).toEqual(["first wrote", "first refused", "second began"]);
  });

  it("binds only the bytes of a view over part of a larger buffer", async () => {
    const storage = freshObject();
    const view = new Uint8Array([0x01, 0x02, 0x03, 0x04]).subarray(1, 3);

    const [row] = await storage.transaction(async (tx) => {
      await tx.exec("CREATE TABLE note (body BLOB NOT NULL)", []);
      await tx.exec("INSERT INTO note (body) VALUES (?)", [view]);
      return tx.query("SELECT body FROM note", []);
    });

    expect(row?.body).toEqual(new Uint8Array([0x02, 0x03]));
  });

  // Pinned because Node's own SQLite binding differs by line (see the fake
  // host's tests): the core refuses an empty message body before storage, so
  // no host need hold one, but what each does is known.
  it("binds a zero-length byte array as an empty BLOB, which a NOT NULL column takes and reads back", async () => {
    const storage = freshObject();

    const rows = await storage.transaction(async (tx) => {
      await tx.exec("CREATE TABLE note (body BLOB NOT NULL)", []);
      await tx.exec("INSERT INTO note (body) VALUES (?)", [new Uint8Array(0)]);
      return tx.query("SELECT typeof(body) AS kind, length(body) AS size, body FROM note", []);
    });

    expect(rows).toEqual([{ kind: "blob", size: 0, body: new Uint8Array(0) }]);
  });
});
