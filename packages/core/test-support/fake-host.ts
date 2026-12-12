import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqlValue, Storage, StorageRow, StorageTransaction } from "../src/storage/storage.ts";

/**
 * The fake host's storage: a local SQLite file through node:sqlite. Each
 * instance opens its own connection, so a fresh instance over the same file
 * sees only what an earlier one committed, as a hibernated Durable Object would.
 */
export class FakeHostStorage implements Storage {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
  }

  // One connection runs one transaction at a time, as a Durable Object's input
  // gate does: a transaction started while another awaits waits its turn.
  #queue: Promise<unknown> = Promise.resolve();

  transaction<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const next = this.#queue.then(
      () => this.#run(work),
      () => this.#run(work),
    );
    this.#queue = next;
    return next;
  }

  async #run<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const db = this.#db;
    // A flag of this handle, not db.isTransaction: by the time a stale handle
    // is used, a later transaction may be open, and SQLite would otherwise run
    // the statement inside it, or commit it by itself.
    let ended = false;
    const live = (): void => {
      if (ended) throw new Error("This transaction has ended; its handle can no longer be used");
    };
    const tx: StorageTransaction = {
      async exec(sql, params) {
        live();
        db.prepare(sql).run(...params.map(toInput));
      },
      async query(sql, params) {
        live();
        return db
          .prepare(sql)
          .all(...params.map(toInput))
          .map(toRow);
      },
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await work(tx);
      ended = true;
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // Not catch-and-continue: the transaction is undone and the error goes on.
      // SQLite may already have ended it (OR ROLLBACK, some I/O errors), and a
      // second rollback would replace the real error with its own.
      ended = true;
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}

function toInput(value: SqlValue): SQLInputValue {
  return value;
}

// Built with Object.fromEntries, because assigning to a plain object would send
// a column named __proto__ to the prototype setter instead of keeping it.
function toRow(record: Readonly<Record<string, unknown>>): StorageRow {
  return Object.fromEntries(Object.entries(record).map(([column, value]) => [column, toSqlValue(column, value)]));
}

function toSqlValue(column: string, value: unknown): SqlValue {
  if (typeof value === "bigint") throw new Error(`Column ${column} returned a bigint, which the core never stores`);
  if (value === null || typeof value === "string" || typeof value === "number" || value instanceof Uint8Array) {
    return value;
  }
  throw new Error(`Column ${column} returned an unexpected ${typeof value}`);
}
