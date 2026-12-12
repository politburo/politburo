import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { describeEventStoreContract } from "./event-store-contract.ts";
import { FakeHostStorage } from "./fake-host.ts";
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
