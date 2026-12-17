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

  it.each([
    ["OR ROLLBACK", "INSERT OR ROLLBACK INTO note (id) VALUES ('n1')"],
    ["or rollback in lower case", "insert or rollback into note (id) values ('n1')"],
    [
      "a trigger that raises ROLLBACK",
      "CREATE TRIGGER note_once BEFORE INSERT ON note BEGIN SELECT RAISE(ROLLBACK, 'refused'); END",
    ],
  ])("refuses %s before it runs, and the object goes on serving", async (_name, statement) => {
    const storage = freshObject();
    await storage.transaction(async (tx) => {
      await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []);
      await tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]);
    });

    const refused = storage.transaction(async (tx) => {
      await tx.exec("INSERT INTO note (id) VALUES (?)", ["n2"]);
      await tx.exec(statement, []);
    });

    await expect(refused).rejects.toThrow(/may not end its transaction itself/);
    const rows = await storage.transaction(async (tx) => {
      await tx.exec("INSERT INTO note (id) VALUES (?)", ["n3"]);
      return tx.query("SELECT id FROM note ORDER BY id", []);
    });
    expect(rows).toEqual([{ id: "n1" }, { id: "n3" }]);
  });
});
