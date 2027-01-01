import type { StorageTransaction } from "../src/storage/storage.ts";

/** Recreate a pre-summary ledger after the test has undone the later DDL. */
export async function olderMigrations(tx: StorageTransaction, firstMissing: number): Promise<void> {
  await tx.exec("DROP TABLE IF EXISTS migration_summary", []);
  await tx.exec("DELETE FROM schema_migrations WHERE step >= ?", [firstMissing]);
}
