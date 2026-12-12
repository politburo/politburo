/** A value SQLite can store and return. */
export type SqlValue = string | number | null | Uint8Array;

export type StorageRow = Readonly<Record<string, SqlValue>>;

/** Statements inside one transaction. SQL is always parameterised. */
export interface StorageTransaction {
  exec(sql: string, params: readonly SqlValue[]): Promise<void>;
  query(sql: string, params: readonly SqlValue[]): Promise<readonly StorageRow[]>;
}

/**
 * Storage as the design describes it: async, one transaction per operation,
 * SQLite dialect. If `work` throws, nothing it wrote is kept.
 */
export interface Storage {
  transaction<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T>;
}
