/**
 * A value SQLite can store and return. A BLOB comes back as a `Uint8Array`
 * holding the bytes written: a host whose binding returns another type, such
 * as an `ArrayBuffer`, converts it.
 */
export type SqlValue = string | number | null | Uint8Array;

export type StorageRow = Readonly<Record<string, SqlValue>>;

/**
 * Statements inside one transaction. SQL is always parameterised.
 *
 * Calls are made one after another, each awaited before the next. The handle
 * is closed when its transaction ends, whether it committed or rolled back:
 * `exec` and `query` on it then throw and run nothing.
 *
 * No statement may end the transaction itself: no `BEGIN`, `COMMIT`,
 * `ROLLBACK` or `SAVEPOINT`, no `OR ROLLBACK` and no trigger that raises
 * `ROLLBACK`. Only the store begins and ends a transaction. A Durable Object
 * cannot survive SQLite ending one under it, so a host may refuse such a
 * statement before it runs.
 */
export interface StorageTransaction {
  exec(sql: string, params: readonly SqlValue[]): Promise<void>;
  query(sql: string, params: readonly SqlValue[]): Promise<readonly StorageRow[]>;
}

/**
 * Storage as the design describes it: async, one transaction per operation,
 * SQLite dialect. If `work` throws, nothing it wrote is kept. The transaction
 * ends when `work` settles, and the handle given to `work` is closed with it,
 * so a statement that outlives its transaction cannot be committed by itself.
 */
export interface Storage {
  transaction<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T>;
}
