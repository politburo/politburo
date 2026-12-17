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

// SQLite ends the transaction itself on OR ROLLBACK or RAISE(ROLLBACK). The
// storage contract forbids such a statement, since a Durable Object cannot
// survive one; the fake runs it and reports its error, not a failed rollback.
describe("fake host over a SQLite file: a statement that ends its transaction", () => {
  it("reports the error that ended a transaction, not a failed rollback", async () => {
    const storage = open();
    await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));
    await storage.transaction((tx) => tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]));

    // OR ROLLBACK makes SQLite end the transaction itself before the error reaches the store.
    const failing = storage.transaction((tx) => tx.exec("INSERT OR ROLLBACK INTO note (id) VALUES (?)", ["n1"]));

    await expect(failing).rejects.toThrow(/UNIQUE constraint failed/);
  });
});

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
