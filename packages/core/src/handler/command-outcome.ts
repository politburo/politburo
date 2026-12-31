import { z } from "zod";
import type { CommandId } from "../event/event.ts";
import type { JsonObject, JsonValue } from "../json/json.ts";
import { plainJsonObjectText } from "../json/json-text.ts";
import { parsePlainJsonObject } from "../json/plain-json.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Instant } from "../time/time.ts";

/**
 * What handling a command came to, as stored against its command id.
 *
 * A success stores the sequence numbers of the first and last events it
 * appended, not the events: the log holds them, and a retry reads them back.
 * They are consecutive, because one handler appends all of a command's events
 * in one transaction, and the store gives each the next sequence number. A
 * success that appended nothing stores no range. A domain error is stored as
 * it was returned, as plain JSON. Read back, the error is any plain JSON until the
 * handler, which alone knows its error type, parses it.
 */
export type CommandOutcome<Error = JsonObject> =
  | { readonly kind: "events"; readonly first: number; readonly last: number }
  | { readonly kind: "no_events" }
  | { readonly kind: "error"; readonly error: Error };

/** The outcome stored for a command id, and the name of the command that stored it. */
export type RecordedOutcome = {
  readonly fingerprint?: string;
  readonly commandName: string;
  readonly outcome: CommandOutcome<JsonValue>;
};

const sequence = z.int().min(1);

const outcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("events"), first: sequence, last: sequence }),
  z.strictObject({ kind: z.literal("no_events") }),
  // No check of its own: the column's parser has already parsed the whole
  // outcome as plain JSON, and the handler parses the error's shape.
  z.strictObject({ kind: z.literal("error"), error: z.custom<JsonValue>() }),
]) satisfies z.ZodType<CommandOutcome<JsonValue>>;

const outcomeRow = z.object({
  // SQLite stores a lone surrogate as U+FFFD, so the name read back on a
  // retry would differ from the handler's, and the retry would throw.
  command_name: z
    .string()
    .min(1)
    .refine((name) => name.isWellFormed(), "not well-formed UTF-16"),
  request_fingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  outcome: plainJsonObjectText.pipe(outcome),
});

/**
 * The outcome stored for a command id, if it was handled before. Throws on a
 * row that does not parse: only {@link recordOutcome} writes the table, so
 * such a row is a bug or corruption.
 */
export async function readOutcome(tx: StorageTransaction, id: CommandId): Promise<RecordedOutcome | undefined> {
  const [row] = await tx.query(
    "SELECT command_name, outcome, request_fingerprint FROM command_outcomes WHERE command_id = ?",
    [id],
  );
  if (row === undefined) return undefined;
  const parsed = outcomeRow.safeParse(row);
  if (!parsed.success)
    throw new Error(`The outcome of command ${id} does not parse:\n${z.prettifyError(parsed.error)}`);
  const { command_name: commandName, outcome, request_fingerprint: fingerprint } = parsed.data;
  return fingerprint === null ? { commandName, outcome } : { commandName, outcome, fingerprint };
}

/**
 * Stores the outcome of a command, in the transaction that appended its
 * events. A command id that already has an outcome is refused by the table's
 * primary key, and the transaction rolls back.
 *
 * The row goes through the parser {@link readOutcome} uses before it is
 * written, so a retry can always read what was stored. Throws, writing
 * nothing, on an outcome that is not plain JSON at run time and on an empty
 * command name: both are bugs in the handler.
 */
export async function recordOutcome(
  tx: StorageTransaction,
  record: {
    readonly commandId: CommandId;
    readonly commandName: string;
    readonly outcome: CommandOutcome;
    readonly fingerprint?: string;
    readonly recordedAt: Instant;
  },
): Promise<void> {
  const plain = parsePlainJsonObject(record.outcome);
  if (!plain.ok) {
    throw new Error(
      `The outcome of command ${record.commandId} is not plain JSON: ${plain.error.reason} at ${plain.error.path}`,
    );
  }
  const row = {
    request_fingerprint: record.fingerprint ?? null,
    command_name: record.commandName,
    outcome: JSON.stringify(plain.value),
  };
  const readable = outcomeRow.safeParse(row);
  if (!readable.success) {
    throw new Error(
      `The outcome of command ${record.commandId} could not be read back:\n${z.prettifyError(readable.error)}`,
    );
  }
  await tx.exec(
    "INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at, request_fingerprint) VALUES (?, ?, ?, ?, ?)",
    [record.commandId, row.command_name, row.outcome, record.recordedAt, row.request_fingerprint],
  );
}
