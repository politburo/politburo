import type { ScaffoldStorage } from "../../src/scaffold-storage.ts";

// A deliberately stateful module, used only to prove the harness: the in-memory
// counter must start again on every call, and the stored one must not.

let inMemory = 0;

export function countInMemory(): number {
  inMemory += 1;
  return inMemory;
}

export function countInStorage(storage: ScaffoldStorage): Promise<number> {
  return storage.transaction(async (tx) => {
    await tx.exec(
      "CREATE TABLE IF NOT EXISTS counter (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL)",
      [],
    );
    await tx.exec("INSERT INTO counter (id, value) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET value = value + 1", []);
    const [row] = await tx.query("SELECT value FROM counter WHERE id = 1", []);
    const value = row?.value;
    if (typeof value !== "number") throw new Error("counter row missing after upsert");
    return value;
  });
}
