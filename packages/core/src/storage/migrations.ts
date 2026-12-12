import { z } from "zod";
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
 */
export async function migrate(
  storage: Storage,
  options: { readonly steps: readonly MigrationStep[]; readonly at: Instant },
): Promise<void> {
  const { steps, at } = options;
  for (const [index, { step }] of steps.entries()) {
    if (step !== index + 1) throw new Error(`Migration steps must be numbered from 1 in order: found ${step}`);
  }
  await storage.transaction(async (tx) => {
    await tx.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (step INTEGER PRIMARY KEY, name TEXT NOT NULL, statements TEXT NOT NULL, applied_at INTEGER NOT NULL)",
      [],
    );
    const recorded = await readRecorded(tx);
    if (recorded.length > steps.length) {
      throw new Error(`Storage records ${recorded.length} migration steps and the code holds ${steps.length}`);
    }
    for (const [index, step] of steps.entries()) {
      const statements = JSON.stringify(step.statements);
      const was = recorded[index];
      if (was !== undefined) {
        if (was.step !== step.step || was.name !== step.name || was.statements !== statements) {
          throw new Error(`Migration step ${step.step} (${step.name}) differs from the step recorded in storage`);
        }
        continue;
      }
      for (const statement of step.statements) await tx.exec(statement, []);
      await tx.exec("INSERT INTO schema_migrations (step, name, statements, applied_at) VALUES (?, ?, ?, ?)", [
        step.step,
        step.name,
        statements,
        at,
      ]);
    }
  });
}

async function readRecorded(tx: StorageTransaction): Promise<readonly z.infer<typeof recordedStep>[]> {
  const rows = await tx.query("SELECT step, name, statements FROM schema_migrations ORDER BY step", []);
  return rows.map((row) => recordedStep.parse(row));
}
