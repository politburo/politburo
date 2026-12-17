import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { instant, openWorkspace, PROJECTORS, type Result, SCHEMA_STEPS, type Storage } from "@politburo/core";
import { describe, expect, it } from "vitest";
import type { WorkspaceObject } from "./workspace-object.ts";

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}

const OPENED_AT = made(instant(1_000));
const LATER = made(instant(2_000));

type Stub = DurableObjectStub<WorkspaceObject>;

function newObject(): Stub {
  return env.WORKSPACE.get(env.WORKSPACE.newUniqueId());
}

/** Runs `work` on the object's storage, as one call into the object. */
function inObject<T>(stub: Stub, work: (storage: Storage, instance: WorkspaceObject) => Promise<T>): Promise<T> {
  return runInDurableObject(stub, (instance: WorkspaceObject) => work(instance.storage, instance));
}

const SCHEMA_SQL = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name";
const RECORDED_SQL = "SELECT step, name, applied_at FROM schema_migrations ORDER BY step";
const PROJECTORS_SQL = "SELECT projector, version, rebuilt_at FROM projector_versions ORDER BY projector";

describe("a workspace's Durable Object", () => {
  it("is opened by openWorkspace: every schema step and every projector is recorded", async () => {
    const stub = newObject();

    await inObject(stub, (storage) => openWorkspace(storage, { at: OPENED_AT }));

    const [recorded, projectors] = await inObject(stub, (storage) =>
      storage.transaction(async (tx) => [await tx.query(RECORDED_SQL, []), await tx.query(PROJECTORS_SQL, [])]),
    );
    expect(recorded).toEqual(SCHEMA_STEPS.map(({ step, name }) => ({ step, name, applied_at: OPENED_AT })));
    expect(projectors).toEqual(
      PROJECTORS.map(({ name, version }) => ({ projector: name, version, rebuilt_at: OPENED_AT })).sort((a, b) =>
        a.projector < b.projector ? -1 : 1,
      ),
    );
    expect(projectors).not.toEqual([]);
  });

  it("changes nothing when it is opened a second time", async () => {
    const stub = newObject();
    await inObject(stub, (storage) => openWorkspace(storage, { at: OPENED_AT }));
    const read = (): Promise<unknown> =>
      inObject(stub, (storage) =>
        storage.transaction(async (tx) => [
          await tx.query(SCHEMA_SQL, []),
          await tx.query(RECORDED_SQL, []),
          await tx.query(PROJECTORS_SQL, []),
        ]),
      );
    const before = await read();

    await inObject(stub, (storage) => openWorkspace(storage, { at: LATER }));

    expect(await read()).toEqual(before);
  });

  it("keeps nothing in memory between calls: evicted, a new instance reads what was committed", async () => {
    const stub = newObject();
    const first = await inObject(stub, async (storage, instance) => {
      await openWorkspace(storage, { at: OPENED_AT });
      await storage.transaction(async (tx) => {
        await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []);
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["kept"]);
      });
      const refused = storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["dropped"]);
        throw new Error("decision refused");
      });
      await expect(refused).rejects.toThrow("decision refused");
      return instance;
    });

    await evictDurableObject(stub);

    const [second, notes, recorded] = await inObject(stub, async (storage, instance) => [
      instance,
      await storage.transaction((tx) => tx.query("SELECT id FROM note", [])),
      await storage.transaction((tx) => tx.query(RECORDED_SQL, [])),
    ]);
    expect(second).not.toBe(first);
    expect(notes).toEqual([{ id: "kept" }]);
    expect(recorded).toHaveLength(SCHEMA_STEPS.length);
  });
});
