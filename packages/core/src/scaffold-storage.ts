// PROVISIONAL. Written by the repository scaffold (#29) only to prove the test
// harness and the fake host. The core kernel (#3) replaces it with the real
// storage interface, whose name will come from the design's vocabulary. Do not
// build on this name.

/** A value SQLite can store and return. */
export type ScaffoldSqlValue = string | number | null | Uint8Array;

export type ScaffoldRow = Readonly<Record<string, ScaffoldSqlValue>>;

/** Statements inside one transaction. SQL is always parameterised. */
export interface ScaffoldTransaction {
  exec(sql: string, params: readonly ScaffoldSqlValue[]): Promise<void>;
  query(sql: string, params: readonly ScaffoldSqlValue[]): Promise<readonly ScaffoldRow[]>;
}

/**
 * Storage as the design describes it: async, one transaction per operation,
 * SQLite dialect. If `work` throws, nothing it wrote is kept.
 */
export interface ScaffoldStorage {
  transaction<T>(work: (tx: ScaffoldTransaction) => Promise<T>): Promise<T>;
}
