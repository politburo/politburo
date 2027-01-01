import type { StorageTransaction } from "../src/storage/storage.ts";

/** Recreate a pre-summary ledger after the test has undone the later DDL. */
export async function olderMigrations(tx: StorageTransaction, firstMissing: number): Promise<void> {
  // The step 34 table is independent of the older tables these fixtures rebuild.
  if (firstMissing <= 34) await tx.exec("DROP TABLE IF EXISTS membership_report", []);
  await tx.exec("DROP TABLE IF EXISTS migration_summary", []);
  await tx.exec("DELETE FROM schema_migrations WHERE step >= ?", [firstMissing]);
}
