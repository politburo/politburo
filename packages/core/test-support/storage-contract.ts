import { describe, expect, it } from "vitest";
import type { Storage, StorageTransaction } from "../src/storage/storage.ts";

/**
 * Tests any implementation of the storage interface. The store
 * under test is passed in, so the same tests can later run against a real
 * Durable Object in the host package.
 */
export function describeStorageContract(name: string, open: () => Storage): void {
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

    it("returns a BLOB as a Uint8Array holding the bytes written, a zero byte included", async () => {
      const storage = open();
      const bytes = new Uint8Array([0x61, 0x00, 0x62, 0xff]);
      await storage.transaction(async (tx) => {
        await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY, body BLOB NOT NULL)", []);
        await tx.exec("INSERT INTO note (id, body) VALUES (?, ?)", ["n1", bytes]);
      });

      const [row] = await storage.transaction((tx) => tx.query("SELECT body FROM note WHERE id = ?", ["n1"]));

      expect(row?.body).toBeInstanceOf(Uint8Array);
      expect(row?.body).toEqual(bytes);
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

    it("keeps nothing from a transaction that throws, and rejects with the very error the work threw", async () => {
      const storage = open();
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));
      const thrown = new Error("decision refused");

      const failing = storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]);
        throw thrown;
      });

      // The error itself, not one with the same message: runDue tells the
      // work's failure from the store's own by identity.
      await expect(failing).rejects.toBe(thrown);
      const rows = await storage.transaction((tx) => tx.query("SELECT id FROM note", []));
      expect(rows).toEqual([]);
    });

    it("rejects with the very error a statement gave, when the work throws it on", async () => {
      const storage = open();
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));
      let given: unknown;

      const failing = storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]);
        try {
          await tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]);
        } catch (error) {
          given = error;
          throw error;
        }
      });

      await expect(failing).rejects.toBeDefined();
      expect(given).toBeDefined();
      await expect(failing).rejects.toBe(given);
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

    it("closes a handle when its transaction commits: a later statement throws and writes nothing", async () => {
      const storage = open();
      const handles: StorageTransaction[] = [];
      await storage.transaction(async (tx) => {
        await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []);
        handles.push(tx);
      });
      const [stale] = handles;
      if (stale === undefined) throw new Error("the transaction did not run");

      await expect(stale.exec("INSERT INTO note (id) VALUES (?)", ["late"])).rejects.toThrow(/transaction has ended/);
      await expect(stale.query("SELECT id FROM note", [])).rejects.toThrow(/transaction has ended/);
      // Also while a later transaction is open, which the statement must not join.
      await storage.transaction(async () => {
        await expect(stale.exec("INSERT INTO note (id) VALUES (?)", ["later"])).rejects.toThrow(
          /transaction has ended/,
        );
      });

      const rows = await storage.transaction((tx) => tx.query("SELECT id FROM note", []));
      expect(rows).toEqual([]);
    });

    it("closes a handle when its transaction rolls back: a later statement throws and writes nothing", async () => {
      const storage = open();
      await storage.transaction((tx) => tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []));
      const handles: StorageTransaction[] = [];
      const failing = storage.transaction(async (tx) => {
        handles.push(tx);
        throw new Error("decision refused");
      });
      await expect(failing).rejects.toThrow("decision refused");
      const [stale] = handles;
      if (stale === undefined) throw new Error("the transaction did not run");

      await expect(stale.exec("INSERT INTO note (id) VALUES (?)", ["late"])).rejects.toThrow(/transaction has ended/);
      await expect(stale.query("SELECT id FROM note", [])).rejects.toThrow(/transaction has ended/);

      const rows = await storage.transaction((tx) => tx.query("SELECT id FROM note", []));
      expect(rows).toEqual([]);
    });

    it.each([
      ["OR ROLLBACK", "INSERT OR ROLLBACK INTO note (id) VALUES ('n9')"],
      ["or rollback in lower case", "insert or rollback into note (id) values ('n9')"],
      [
        "a trigger that raises ROLLBACK",
        "CREATE TRIGGER note_once BEFORE INSERT ON note BEGIN SELECT RAISE(ROLLBACK, 'refused'); END",
      ],
      ["BEGIN", "BEGIN"],
      ["COMMIT", "COMMIT"],
      ["END", "  end transaction"],
      ["SAVEPOINT", "SAVEPOINT inner"],
      ["RELEASE", "RELEASE inner"],
      ["ROLLBACK", "ROLLBACK"],
      ["COMMIT after a line comment", "-- flush\nCOMMIT"],
      ["COMMIT after a block comment", "/* flush */ COMMIT"],
    ])("refuses %s before it runs, and goes on serving", async (_name, statement) => {
      const storage = open();
      await storage.transaction(async (tx) => {
        await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY)", []);
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["n1"]);
      });

      const refused = storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["n2"]);
        await tx.exec(statement, []);
      });

      await expect(refused).rejects.toThrow(/may not begin or end a transaction/);
      const rows = await storage.transaction(async (tx) => {
        await tx.exec("INSERT INTO note (id) VALUES (?)", ["n3"]);
        return tx.query("SELECT id FROM note ORDER BY id", []);
      });
      expect(rows).toEqual([{ id: "n1" }, { id: "n3" }]);
    });

    it("runs a statement with a trigger that raises ABORT, or a name that only contains the word", async () => {
      const storage = open();

      const rows = await storage.transaction(async (tx) => {
        await tx.exec("CREATE TABLE note (id TEXT PRIMARY KEY, rollback_reason TEXT)", []);
        await tx.exec("CREATE TRIGGER note_kept BEFORE DELETE ON note BEGIN SELECT RAISE(ABORT, 'kept'); END", []);
        await tx.exec("INSERT INTO note (id, rollback_reason) VALUES (?, ?)", ["n1", "none"]);
        return tx.query("SELECT id, rollback_reason FROM note", []);
      });

      expect(rows).toEqual([{ id: "n1", rollback_reason: "none" }]);
    });
  });
}
