import type { SqliteDatabase, SqliteStatement } from "kysely";

// A statement returns rows when it reads, or when it writes with RETURNING,
// which Better Auth's adapter uses for its inserts and updates.
const READS = /^\s*(select|with|pragma)\b|\breturning\b/i;

/**
 * Kysely's SQLite database over a Durable Object's own SQLite. The object's
 * storage is synchronous, as Kysely's SQLite driver expects, and refuses
 * BEGIN and COMMIT, so Better Auth is told to use no transaction: the object
 * runs one request's statements at a time anyway.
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
          const cursor = sql.exec(query, ...parameters);
          // Draining the cursor runs the statement to its end.
          cursor.toArray();
          return { changes: cursor.rowsWritten, lastInsertRowid: 0 };
        },
        iterate(parameters: readonly unknown[]): IterableIterator<unknown> {
          return sql.exec(query, ...parameters);
        },
      };
    },
  };
}
