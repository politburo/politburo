import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commandId } from "../src/event/event.ts";
import { appendEvents, openEventStore, readStream } from "../src/event-store/event-store.ts";
import type { Host } from "../src/host/host.ts";
import type { StorageTransaction } from "../src/storage/storage.ts";
import { duration, instant } from "../src/time/time.ts";
import { describeEventStoreContract } from "./event-store-contract.ts";
import { FakeHostStorage, fakeHost } from "./fake-host.ts";
import { FakeWake } from "./fake-wake.ts";
import { describeUnavailableOverrides } from "./notification-overrides-contract.ts";
import { describePushNoticesContract } from "./push-notices-contract.ts";
import { describeStorageContract } from "./storage-contract.ts";

const directory = mkdtempSync(join(tmpdir(), "politburo-fake-host-"));
const opened: FakeHostStorage[] = [];
afterAll(() => {
  for (const storage of opened) storage.close();
  rmSync(directory, { recursive: true, force: true });
});

// A new SQLite file on every call, so each test starts from empty storage.
function open(): FakeHostStorage {
  const storage = new FakeHostStorage(join(directory, `${opened.length}.sqlite`));
  opened.push(storage);
  return storage;
}

describeStorageContract("fake host over a SQLite file", open);
describeEventStoreContract("fake host over a SQLite file", open);

describeUnavailableOverrides("fake host settings", () => fakeHost(open()).notificationOverrides);
describePushNoticesContract("fake host push", () => fakeHost(open()).pushNotices);

describe("fakeHost", () => {
  it("builds every part the core needs, and refuses every run by default", async () => {
    const host: Host = fakeHost(open());
    const timeout = duration(1_000);
    if (!timeout.ok) throw new Error("test values did not parse");

    const run = await host.runner.run({ argv: ["true"], env: {}, timeout: timeout.value });
    const key = await host.secrets.get("credential_key");
    const caller = await host.identity.identify(new Request("https://workspace.invalid/"));

    expect([run, key, caller]).toEqual([
      { ok: false, error: { code: "runner_not_available" } },
      { ok: false, error: { code: "secret_absent", name: "credential_key" } },
      { kind: "none" },
    ]);
  });

  it("uses a part it is given in place of a fresh one", () => {
    const wake = new FakeWake();

    expect(fakeHost(open(), { wake }).wake).toBe(wake);
  });
});

// The contract's `open` gives empty storage each time, so reopening the same
// file, as a Durable Object does after hibernating, is tested here.
describe("fake host over a SQLite file: reopened storage", () => {
  it("opens a second time over a new connection, changing nothing and keeping the events", async () => {
    const file = join(directory, "reopened.sqlite");
    const at = instant(1_000);
    const later = instant(9_000);
    const command = commandId("cmd-1");
    if (!at.ok || !later.ok || !command.ok) throw new Error("test values did not parse");
    const stream = { kind: "position", id: "alpha" };
    const recorded = "SELECT step, name, statements, applied_at FROM schema_migrations ORDER BY step";

    const first = new FakeHostStorage(file);
    await openEventStore(first, { at: at.value });
    const appended = await first.transaction((tx) =>
      appendEvents(tx, {
        stream,
        expectedVersion: 0,
        recordedAt: at.value,
        events: ["a", "b"].map((name) => ({
          type: "PositionCreated",
          v: 1,
          stream,
          assertedBy: { kind: "control_plane" },
          occurredAt: at.value,
          commandId: command.value,
          payload: { name },
        })),
      }),
    );
    const steps = await first.transaction((tx) => tx.query(recorded, []));
    first.close();

    const second = new FakeHostStorage(file);
    opened.push(second);
    await openEventStore(second, { at: later.value });

    expect(await second.transaction((tx) => tx.query(recorded, []))).toEqual(steps);
    const read = await second.transaction((tx) => readStream(tx, stream));
    expect(read.map((stored) => [stored.sequence, stored.streamVersion, stored.payload.name])).toEqual([
      [1, 1, "a"],
      [2, 2, "b"],
    ]);
    expect(appended).toEqual({ ok: true, value: read });
  });
});

// Calls on one transaction are made one after another. What happens when a
// caller breaks that depends on how a host schedules the calls, so it is pinned
// here for the fake host and is not part of the contract: here it fails loudly
// and keeps nothing.
describe("fake host over a SQLite file: calls started together in one transaction", () => {
  it("rejects two appends started together, and stores nothing", async () => {
    const at = instant(1_000);
    const command = commandId("cmd-1");
    if (!at.ok || !command.ok) throw new Error("test values did not parse");
    const storage = open();
    await openEventStore(storage, { at: at.value });
    const appendTo = (tx: StorageTransaction, id: string) => {
      const stream = { kind: "position", id };
      return appendEvents(tx, {
        stream,
        expectedVersion: 0,
        recordedAt: at.value,
        events: [
          {
            type: "PositionCreated",
            v: 1,
            stream,
            assertedBy: { kind: "control_plane" },
            occurredAt: at.value,
            commandId: command.value,
            payload: { name: id },
          },
        ],
      });
    };

    const together = storage.transaction((tx) => Promise.all([appendTo(tx, "alpha"), appendTo(tx, "beta")]));

    await expect(together).rejects.toThrow(/may not replace a stored event/);
    const stored = await storage.transaction((tx) => tx.query("SELECT sequence FROM events", []));
    expect(stored).toEqual([]);
  });
});

// node:sqlite binds a zero-length byte array differently on different Node
// lines, and even by how the array was made, so what the fake host does with
// one is pinned here, not in the contract. The core refuses an empty message
// body before storage (`message_body_empty`), so no host need hold one; this
// keeps the difference in view should anything else bind an empty BLOB. Only
// the lines seen are pinned: 22, which CI runs, and 26.
describe("fake host over a SQLite file: a zero-length byte array", () => {
  const nodeLine = Number(process.versions.node.split(".")[0]);
  const seen = nodeLine === 22 || nodeLine === 26;
  const stored = [{ kind: "blob", size: 0, body: new Uint8Array(0) }];

  it.skipIf(!seen)("binds a new empty array as an empty BLOB, on every line seen", async () => {
    const storage = open();

    const rows = await storage.transaction(async (tx) => {
      await tx.exec("CREATE TABLE note (body BLOB NOT NULL)", []);
      await tx.exec("INSERT INTO note (body) VALUES (?)", [new Uint8Array(0)]);
      return tx.query("SELECT typeof(body) AS kind, length(body) AS size, body FROM note", []);
    });

    expect(rows).toEqual(stored);
  });

  // The array TextEncoder gives for an empty text, which a body's writer
  // would bind: Node 22 binds it as NULL, so the column's NOT NULL refuses it.
  it.skipIf(!seen)("binds the UTF-8 of an empty text as NULL on Node 22, and as an empty BLOB on 26", async () => {
    const storage = open();
    await storage.transaction((tx) => tx.exec("CREATE TABLE note (body BLOB NOT NULL)", []));

    const insert = storage.transaction((tx) =>
      tx.exec("INSERT INTO note (body) VALUES (?)", [new TextEncoder().encode("")]),
    );

    if (nodeLine === 22) {
      await expect(insert).rejects.toThrow(/NOT NULL constraint failed/);
      expect(await storage.transaction((tx) => tx.query("SELECT body FROM note", []))).toEqual([]);
    } else {
      await insert;
      expect(
        await storage.transaction((tx) =>
          tx.query("SELECT typeof(body) AS kind, length(body) AS size, body FROM note", []),
        ),
      ).toEqual(stored);
    }
  });
});
