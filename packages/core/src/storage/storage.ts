import type { StoredEvent } from "../event/event.ts";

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
 * No statement may begin or end a transaction: only the store does. A host
 * runs `refuseTransactionControl` on each statement before it runs it.
 */
export interface StorageTransaction {
  /** Optional local indexes for a host. Runs inside the command, before commit. No remote calls. */
  readonly commandEvents?: (events: readonly StoredEvent[]) => Promise<void>;
  exec(sql: string, params: readonly SqlValue[]): Promise<void>;
  query(sql: string, params: readonly SqlValue[]): Promise<readonly StorageRow[]>;
}

/**
 * Storage as the design describes it: async, one transaction per operation,
 * SQLite dialect. If `work` throws, nothing it wrote is kept, and the
 * transaction rejects with the very value `work` threw, neither wrapped nor
 * copied, unless undoing the work fails, when it rejects with an error of its
 * own: `runDue` tells the work's failure from the store's own by that
 * identity. The transaction ends when `work` settles, and the handle given to
 * `work` is closed with it, so a statement that outlives its transaction
 * cannot be committed by itself.
 */
export interface Storage {
  transaction<T>(work: (tx: StorageTransaction) => Promise<T>): Promise<T>;
}

// After any leading whitespace and comments, which SQLite skips.
const TRANSACTION_STATEMENT = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:BEGIN|COMMIT|END|SAVEPOINT|RELEASE)\b/i;
const ROLLBACK = /\bROLLBACK\b/i;

/**
 * Throws on a statement that would begin or end a transaction: one that
 * starts, after any comments, with `BEGIN`, `COMMIT`, `END`, `SAVEPOINT`, `RELEASE` or `ROLLBACK`,
 * and any that holds the word `ROLLBACK`, since `OR ROLLBACK` and a trigger's
 * `RAISE(ROLLBACK)` make SQLite end the transaction itself. A Durable Object
 * cannot survive that: its commit fails, the call fails with "internal
 * error" and the statement's own error is lost. Every host runs this check,
 * so the core's tests on the fake host fail as the Durable Object would.
 *
 * The check reads the text, so a name, comment or literal holding the word
 * `ROLLBACK` is refused too; the core has none. A name such as
 * `rollback_reason` is not the word and passes.
 */
export function refuseTransactionControl(statement: string): void {
  if (TRANSACTION_STATEMENT.test(statement) || ROLLBACK.test(statement)) {
    throw new Error(`A statement may not begin or end a transaction; only the store does: ${statement}`);
  }
}
