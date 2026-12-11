import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ScaffoldRow, ScaffoldSqlValue, ScaffoldStorage, ScaffoldTransaction } from "../src/scaffold-storage.ts";

/**
 * The fake host's storage: a local SQLite file through node:sqlite. Each
 * instance opens its own connection, so a fresh instance over the same file
 * sees only what an earlier one committed, as a hibernated Durable Object would.
 */
export class FakeHostStorage implements ScaffoldStorage {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
  }

  // One connection runs one transaction at a time, as a Durable Object's input
  // gate does: a transaction started while another awaits waits its turn.
  #queue: Promise<unknown> = Promise.resolve();

  transaction<T>(work: (tx: ScaffoldTransaction) => Promise<T>): Promise<T> {
    const next = this.#queue.then(
      () => this.#run(work),
      () => this.#run(work),
    );
    this.#queue = next;
    return next;
  }

  async #run<T>(work: (tx: ScaffoldTransaction) => Promise<T>): Promise<T> {
    const db = this.#db;
    const tx: ScaffoldTransaction = {
      async exec(sql, params) {
        db.prepare(sql).run(...params.map(toInput));
      },
      async query(sql, params) {
        return db
          .prepare(sql)
          .all(...params.map(toInput))
          .map(toRow);
      },
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await work(tx);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // Not catch-and-continue: the transaction is undone and the error goes on.
      // SQLite may already have ended it (OR ROLLBACK, some I/O errors), and a
      // second rollback would replace the real error with its own.
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}

function toInput(value: ScaffoldSqlValue): SQLInputValue {
  return value;
}

// Built with Object.fromEntries, because assigning to a plain object would send
// a column named __proto__ to the prototype setter instead of keeping it.
function toRow(record: Readonly<Record<string, unknown>>): ScaffoldRow {
  return Object.fromEntries(Object.entries(record).map(([column, value]) => [column, toSqlValue(column, value)]));
}

function toSqlValue(column: string, value: unknown): ScaffoldSqlValue {
  if (typeof value === "bigint") throw new Error(`Column ${column} returned a bigint, which the core never stores`);
  if (value === null || typeof value === "string" || typeof value === "number" || value instanceof Uint8Array) {
    return value;
  }
  throw new Error(`Column ${column} returned an unexpected ${typeof value}`);
}
