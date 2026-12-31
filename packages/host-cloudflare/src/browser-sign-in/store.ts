import type { SqliteDatabase, SqliteStatement } from "kysely";

// A statement returns rows when it reads, or when it writes with RETURNING,
// which Better Auth's adapter uses for its inserts and updates.
const READS = /^\s*(select|with|pragma)\b|\breturning\b/i;

/**
 * Kysely's SQLite database over a Durable Object's own SQLite. The object's
 * storage is synchronous, as Kysely's SQLite driver expects, and refuses
 * BEGIN and COMMIT. The directory wraps the whole operation in a platform
 * storage transaction, so the adapter never starts a nested one.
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
