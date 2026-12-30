import type { SqliteDatabase, SqliteStatement } from "kysely";

// A statement returns rows when it reads, or when it writes with RETURNING,
// which Better Auth's adapter uses for its inserts and updates.
const READS = /^\s*(select|with|pragma)\b|\breturning\b/i;

/**
 * Kysely's SQLite database over a Durable Object's own SQLite. The object's
 * storage is synchronous, as Kysely's SQLite driver expects, and refuses
 * BEGIN and COMMIT, so Better Auth is told to use no transaction. What that
 * loses is that a call's statements stand or fall together: when a later
 * statement throws, the earlier ones stay. The object does not run one
 * request at a time, since another may start wherever one awaits, but each
 * statement is whole, so a one-use link is used once even when it is opened
 * many times at once.
 */
export function objectDatabase(sql: SqlStorage): SqliteDatabase {
  return {
    close(): void {},
    prepare(query: string): SqliteStatement {
      return {
        reader: READS.test(query),
        all(parameters: readonly unknown[]): unknown[] {
          return sql.exec(query, ...parameters).toArray();
        },
        run(parameters: readonly unknown[]) {
          // Draining the cursor runs the statement to its end. The cursor's
          // rowsWritten counts index writes too, so the rows changed come
          // from SQLite's own count.
          sql.exec(query, ...parameters).toArray();
          const changes = sql.exec<{ n: number }>("SELECT changes() AS n").one().n;
          return { changes, lastInsertRowid: 0 };
        },
        iterate(parameters: readonly unknown[]): IterableIterator<unknown> {
          return sql.exec(query, ...parameters);
        },
      };
    },
  };
}
