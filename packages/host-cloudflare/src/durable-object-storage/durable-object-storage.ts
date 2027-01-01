import {
  refuseTransactionControl,
  type SqlValue,
  type Storage,
  type StorageRow,
  type StorageTransaction,
  type StoredEvent,
} from "@politburo/core";

type RecordEvents = (
  tx: StorageTransaction,
  native: DurableObjectTransaction,
  events: readonly StoredEvent[],
) => Promise<void>;

/**
 * The core's `Storage` over a Durable Object's built-in SQLite.
 *
 * Each transaction runs inside the platform's own `transaction()`, which
 * commits when its closure resolves and rolls back when it throws; the
 * platform refuses every transaction statement in SQL. The platform
 * also runs a transaction started while another is open only once that one
 * has ended, so this keeps nothing between transactions: not even a queue.
 */
export class DurableObjectStorageAdapter implements Storage {
  readonly #storage: DurableObjectStorage;

  readonly #events: RecordEvents | undefined;

  constructor(storage: DurableObjectStorage, events?: RecordEvents) {
    this.#events = events;
    this.#storage = storage;
  }

  transaction<T>(work: (tx: StorageTransaction, native: DurableObjectTransaction) => Promise<T>): Promise<T> {
    const sql = this.#storage.sql;
    return this.#storage.transaction(async (native) => {
      // A flag of this handle: once its transaction has ended, a statement on
      // it would otherwise run in whatever transaction is open then, or in
      // none and commit by itself.
      let ended = false;
      const run = (
        statement: string,
        params: readonly SqlValue[],
      ): SqlStorageCursor<Record<string, SqlStorageValue>> => {
        if (ended) throw new Error("This transaction has ended; its handle can no longer be used");
        // The platform refuses BEGIN, COMMIT and the like itself, but not a
        // statement that makes SQLite end the transaction, which breaks the object.
        refuseTransactionControl(statement);
        return sql.exec(statement, ...params.map(toBinding));
      };
      const record = this.#events;
      const tx: StorageTransaction = {
        ...(record && { commandEvents: (events: readonly StoredEvent[]) => record(tx, native, events) }),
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
        return await work(tx, native);
      } finally {
        ended = true;
      }
    });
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
