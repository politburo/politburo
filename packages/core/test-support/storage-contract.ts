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
  });
}
