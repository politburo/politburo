import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { FakeHostStorage } from "./fake-host.ts";
import { describeStorageContract } from "./storage-contract.ts";

const directory = mkdtempSync(join(tmpdir(), "politburo-fake-host-"));
const opened: FakeHostStorage[] = [];
afterAll(() => {
  for (const storage of opened) storage.close();
  rmSync(directory, { recursive: true, force: true });
});

describeStorageContract("fake host over a SQLite file", () => {
  const storage = new FakeHostStorage(join(directory, `${opened.length}.sqlite`));
  opened.push(storage);
  return storage;
});
