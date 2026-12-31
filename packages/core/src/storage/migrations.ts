import { z } from "zod";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { Instant } from "../time/time.ts";
import type { Storage, StorageTransaction } from "./storage.ts";

/**
 * One step of the schema. Steps are numbered from 1 with no gaps and run in
 * order. A released step is never edited: a change to the schema is a new
 * step, made expand-then-contract.
 */
export type MigrationStep = {
  readonly step: number;
  readonly name: string;
  /** One SQL statement each, with no parameters. */
  readonly statements: readonly string[];
};

const FORMAT = 1;
const summary = z.object({ format: z.int(), steps: z.int(), digest: z.string() });
const recordedStep = z.object({ step: z.int(), name: z.string(), statements: z.string() });

/**
 * Brings the schema up to the steps given, in one transaction: every step runs
 * and is recorded, or none is. Steps already recorded are left alone, so
 * running it again changes nothing.
 *
 * Throws when the steps are not numbered 1, 2, 3 and so on, when a recorded
 * step differs from the step the code holds (a released step was edited), and
 * when storage records a step the code does not hold (storage written by
 * newer code).
 *
 * This is the only writer of the ledger. A matching summary skips reading
 * the ledger, so an ordinary open no longer detects a row edited or removed
 * by hand while the summary still matches. A change of steps forces the full
 * comparison again. The summary is bootstrap metadata, not a numbered step.
 */
export async function migrate(
  storage: Storage,
  options: { readonly steps: readonly MigrationStep[]; readonly at: Instant },
): Promise<void> {
  const { steps, at } = options;
  for (const [index, { step }] of steps.entries()) {
    if (step !== index + 1) throw new Error(`Migration steps must be numbered from 1 in order: found ${step}`);
  }
  // Keep both the text and its order. Hash outside the storage transaction.
  const digest = await sha256Hex(
    JSON.stringify([FORMAT, steps.map(({ step, name, statements }) => [step, name, statements])]),
  );
  await storage.transaction(async (tx) => {
    await tx.exec(
      "CREATE TABLE IF NOT EXISTS migration_summary (id INTEGER PRIMARY KEY CHECK (id = 1), format INTEGER NOT NULL, steps INTEGER NOT NULL, digest TEXT NOT NULL)",
      [],
    );
    const [row] = await tx.query("SELECT format, steps, digest FROM migration_summary WHERE id = 1", []);
    const saved = summary.safeParse(row);
    if (
      saved.success &&
      saved.data.format === FORMAT &&
      saved.data.steps === steps.length &&
      saved.data.digest === digest
    )
      return;

    await tx.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (step INTEGER PRIMARY KEY, name TEXT NOT NULL, statements TEXT NOT NULL, applied_at INTEGER NOT NULL)",
      [],
    );
    const recorded = await readRecorded(tx);
    checkPrefix(recorded, steps);
    for (const step of steps.slice(recorded.length)) {
      const statements = JSON.stringify(step.statements);
      for (const statement of step.statements) await tx.exec(statement, []);
      await tx.exec("INSERT INTO schema_migrations (step, name, statements, applied_at) VALUES (?, ?, ?, ?)", [
        step.step,
        step.name,
        statements,
        at,
      ]);
    }
    if (recorded.length !== steps.length) {
      const applied = await readRecorded(tx);
      checkPrefix(applied, steps);
      if (applied.length !== steps.length) throw new Error("Incomplete migration history");
    }
    await tx.exec(
      `INSERT INTO migration_summary (id, format, steps, digest) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET format = excluded.format, steps = excluded.steps, digest = excluded.digest`,
      [FORMAT, steps.length, digest],
    );
  });
}

function checkPrefix(recorded: readonly z.infer<typeof recordedStep>[], steps: readonly MigrationStep[]): void {
  if (recorded.length > steps.length)
    throw new Error(`Storage records ${recorded.length} migration steps and the code holds ${steps.length}`);
  for (const [index, step] of steps.entries()) {
    const was = recorded[index];
    if (was === undefined) return;
    if (was.step !== step.step || was.name !== step.name || was.statements !== JSON.stringify(step.statements)) {
      throw new Error(`Migration step ${step.step} (${step.name}) differs from the step recorded in storage`);
    }
  }
}

async function readRecorded(tx: StorageTransaction): Promise<readonly z.infer<typeof recordedStep>[]> {
  const rows = await tx.query("SELECT step, name, statements FROM schema_migrations ORDER BY step", []);
  return rows.map((row) => recordedStep.parse(row));
}
