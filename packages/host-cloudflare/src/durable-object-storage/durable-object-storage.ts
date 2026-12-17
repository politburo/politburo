import type { SqlValue, Storage, StorageRow, StorageTransaction } from "@politburo/core";

/**
 * The core's `Storage` over a Durable Object's built-in SQLite.
 *
 * Each transaction runs inside the platform's own `transaction()`, which
 * commits when its closure resolves and rolls back when it throws; the
 * platform refuses the SQL statements `BEGIN` and `SAVEPOINT`. The platform
 * also runs a transaction started while another is open only once that one
 * has ended, so this keeps nothing between transactions: not even a queue.
 */
export class DurableObjectStorageAdapter implements Storage {
  readonly #storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  transaction<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T> {
    const sql = this.#storage.sql;
    return this.#storage.transaction(async () => {
      // A flag of this handle: once its transaction has ended, a statement on
      // it would otherwise run in whatever transaction is open then, or in
      // none and commit by itself.
      let ended = false;
      const run = (
        statement: string,
        params: readonly SqlValue[],
      ): SqlStorageCursor<Record<string, SqlStorageValue>> => {
        if (ended) throw new Error("This transaction has ended; its handle can no longer be used");
        refuseEndingTransaction(statement);
        return sql.exec(statement, ...params.map(toBinding));
      };
      const tx: StorageTransaction = {
        async exec(statement, params) {
          run(statement, params);
        },
        async query(statement, params) {
          const cursor = run(statement, params);
          const columns = cursor.columnNames;
          return Array.from(cursor.raw(), (values) => toRow(columns, values));
        },
      };
      try {
        return await work(tx);
      } finally {
        ended = true;
      }
    });
  }
}

/**
 * SQLite ends a transaction itself on `OR ROLLBACK` or a trigger's
 * `RAISE(ROLLBACK)`. Under a Durable Object that breaks the object: the call
 * fails with "internal error", the statement's own error is lost, and later
 * calls to the object fail too. The storage contract forbids such a
 * statement, so it is refused here before it runs. The platform itself
 * refuses `BEGIN`, `SAVEPOINT` and a bare `ROLLBACK`.
 */
function refuseEndingTransaction(statement: string): void {
  if (/\bROLLBACK\b/i.test(statement)) {
    throw new Error(`A statement may not end its transaction itself, as ROLLBACK does: ${statement}`);
  }
}

// The platform binds a BLOB from an ArrayBuffer. A copy, so a view over part
// of a larger buffer binds only its own bytes.
function toBinding(value: SqlValue): string | number | null | ArrayBuffer {
  return value instanceof Uint8Array ? new Uint8Array(value).buffer : value;
}

// Built with Object.fromEntries from the raw values: the platform's own row
// objects (`toArray()`) send a column named __proto__ to the prototype setter
// and lose it.
function toRow(columns: readonly string[], values: readonly SqlStorageValue[]): StorageRow {
  return Object.fromEntries(columns.map((column, index) => [column, toSqlValue(column, values[index])]));
}

function toSqlValue(column: string, value: SqlStorageValue | undefined): SqlValue {
  if (value === undefined) throw new Error(`Column ${column} returned no value`);
  // The platform returns a BLOB as an ArrayBuffer; the core reads a Uint8Array.
  return value instanceof ArrayBuffer ? new Uint8Array(value) : value;
}
