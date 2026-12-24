import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { DUE_RETRY } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { WAKE_AT_KEY } from "../object-wake/object-wake.ts";

// The object's alarm runs the core's `runDue` once the time it was asked for
// is due (#297). The core's own tests show what `runDue` does with a drain's
// end cut off before its returns; here a mark for a position whose drain never
// ended is enough to show the alarm reaches it, since `runDue` passes over
// such a position and takes its mark away. An apply cannot yet drain a
// position over HTTP, so a drain is not staged here.

const ORIGIN = "https://politburo.invalid";

function setting(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const AS_OWNER = `Owner ${setting(env.OWNER_TOKEN, "OWNER_TOKEN")}`;

/** Opens `workspace` by an owner's call, which no route takes. */
async function open(workspace: string): Promise<void> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/no_such_operation`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: AS_OWNER },
      body: "{}",
    }),
  );
  await response.body?.cancel();
}

/** Marks returns due at `at`, sets wake's time waiting to `waiting` and the platform's alarm to now. */
async function markDue(workspace: string, marked: { readonly at: number; readonly waiting: number }): Promise<void> {
  await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance, state) => {
    await instance.storage.transaction((tx) =>
      tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('returns', 'marked', ?)", [marked.at]),
    );
    await state.storage.put(WAKE_AT_KEY, marked.waiting);
    await state.storage.setAlarm(Date.now());
  });
}

async function marks(workspace: string): Promise<readonly unknown[]> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), (instance) =>
    instance.storage.transaction((tx) => tx.query("SELECT kind, stream_id FROM due", [])),
  );
}

describe("the workspace object's alarm", () => {
  it("runs what is due once the time waiting is spent", async () => {
    const workspace = "alarm-due";
    await open(workspace);
    await markDue(workspace, { at: 1, waiting: 1 });

    expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

    expect(await marks(workspace)).toEqual([]);
  });

  it("runs nothing while the time waiting is still ahead", async () => {
    const workspace = "alarm-ahead";
    await open(workspace);
    await markDue(workspace, { at: 1, waiting: Date.now() + 60 * 60 * 1_000 });

    expect(await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace))).toBe(true);

    expect(await marks(workspace)).toEqual([{ kind: "returns", stream_id: "marked" }]);
  });

  // A mark the reader refuses makes `runDue` throw before it asks wake for
  // anything, as a fault opening the workspace would; the time it spent is
  // then gone, so the alarm asks for a retry itself before throwing again.
  it("that throws once the time is spent asks wake for a retry first", async () => {
    const workspace = "alarm-throws";
    await open(workspace);
    await runInDurableObject(env.WORKSPACE.getByName(workspace), async (instance, state) => {
      await instance.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('no-such-kind', 'marked', 1)", []),
      );
      await state.storage.put(WAKE_AT_KEY, 1);
      await state.storage.setAlarm(Date.now());
    });
    const before = Date.now();

    await runDurableObjectAlarm(env.WORKSPACE.getByName(workspace)).catch(() => true);

    const waiting = await runInDurableObject(env.WORKSPACE.getByName(workspace), (_instance, state) =>
      state.storage.get<number>(WAKE_AT_KEY),
    );
    expect(waiting).toBeGreaterThanOrEqual(before + DUE_RETRY);
  });

  it("in a workspace never opened opens nothing", async () => {
    const stub = env.WORKSPACE.getByName("alarm-never-opened");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(WAKE_AT_KEY, 1);
      await state.storage.setAlarm(Date.now());
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const tables = await runInDurableObject(
      stub,
      (_instance, state) =>
        [...state.storage.sql.exec("SELECT name FROM sqlite_schema WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")]
          .length,
    );
    expect(tables).toBe(0);
  });
});
