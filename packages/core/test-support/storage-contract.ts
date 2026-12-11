import { describe, expect, it } from "vitest";
import type { ScaffoldStorage } from "../src/scaffold-storage.ts";

/**
 * Tests any implementation of the provisional storage interface. The store
 * under test is passed in, so the same tests can later run against a real
 * Durable Object in the host package.
 */
export function describeStorageContract(name: string, open: () => ScaffoldStorage): void {
  describe(`${name}: storage contract`, () => {
    it("keeps a row written in one transaction for the next", async () => {
      const storage = open();
      await storage.transaction(async (tx) => {
        await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT NOT NULL)", []);
        await tx.exec("INSERT INTO note (id, body) VALUES (?, ?)", ["n1", "hello"]);
      });

      const rows = await storage.transaction((tx) => tx.query("SELECT id, body FROM note WHERE id = ?", ["n1"]));

      expect(rows).toEqual([{ id: "n1", body: "hello" }]);
    });

    it("returns every column as its own key, whatever its name", async () => {
      const storage = open();

      const rows = await storage.transaction((tx) => tx.query('SELECT 1 AS "__proto__", 2 AS "constructor"', []));

      expect(rows.map((row) => Object.entries(row))).toEqual([
        [
          ["__proto__", 1],
          ["constructor", 2],
        ],
      ]);
    });

    it("keeps nothing from a transaction that throws", async () => {
      const storage = open();
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));

      const failing = storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]);
        throw new Error("decision refused");
      });

      await expect(failing).rejects.toThrow("decision refused");
      const rows = await storage.transaction((tx) => tx.query("SELECT id FROM note", []));
      expect(rows).toEqual([]);
    });

    it("runs transactions started together one after the other", async () => {
      const storage = open();
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));

      await Promise.all(
        ["n1", "n2"].map((id) =>
          storage.transaction(async (tx) => {
            await tx.exec("INSERT INTO note (id) VALUES (?)", [id]);
          }),
        ),
      );

      const rows = await storage.transaction((tx) => tx.query("SELECT id FROM note ORDER BY id", []));
      expect(rows).toEqual([{ id: "n1" }, { id: "n2" }]);
    });

    it("reports the error that ended a transaction, not a failed rollback", async () => {
      const storage = open();
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));
      await storage.transaction((tx) => tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]));

      // OR ROLLBACK makes SQLite end the transaction itself before the error reaches the store.
      const failing = storage.transaction((tx) => tx.exec("INSERT OR ROLLBACK INTO note (id) VALUES (?)", ["n1"]));

      await expect(failing).rejects.toThrow(/UNIQUE constraint failed/);
    });
  });
}
