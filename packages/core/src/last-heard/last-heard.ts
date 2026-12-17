import { z } from "zod";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { type Instant, instant } from "../time/time.ts";

// When the control plane last heard from each position's session: one row per
// position, holding the generation of the binding heard from and the time.
// A contact is not an event: it changes no model, and the log would grow with
// every call a session makes. Only what follows from a lapse, wake's, will be
// an event (package 12). The table is a write-side table of the core, not a
// query model: no projector writes it, and a rebuild does not touch it.

/** The last contact from one position's session: the generation of its binding, and when. */
export type LastHeard = {
  readonly position: PositionId;
  /** The generation of the binding whose token, or report-in, made the contact. */
  readonly generation: number;
  readonly at: Instant;
};

const lastHeardRow = z
  .strictObject({
    position_id: z.string().transform((input, context) => {
      const made = positionId(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    }),
    generation: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
    heard_at: z.int().transform((input, context) => {
      const made = instant(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    }),
  })
  .transform((row): LastHeard => ({ position: row.position_id, generation: row.generation, at: row.heard_at }));

/**
 * Records a contact from a session, in the caller's transaction. The time
 * only moves forward within a generation: a contact at or before the time
 * kept for the same generation changes nothing. A later generation replaces
 * the row whatever its time, since a new binding starts its own record, and a
 * contact from an earlier generation than the row's writes nothing, so an
 * earlier session's time is never read as a later one's. Contacts can arrive
 * out of order, a held receive's ask beside a heartbeat, so the rule is kept
 * by the statement itself, not by the caller.
 *
 * The caller has already checked that the generation was the position's
 * current one. The row goes through the reader's parser first, so a row is
 * never written that could not be read; throws, writing nothing, if it does
 * not parse.
 */
export async function recordContact(tx: StorageTransaction, contact: LastHeard): Promise<void> {
  const row = { position_id: contact.position, generation: contact.generation, heard_at: contact.at };
  const readable = lastHeardRow.safeParse(row);
  if (!readable.success) {
    throw new Error(
      `A contact from position ${contact.position} could not be read back:\n${z.prettifyError(readable.error)}`,
    );
  }
  await tx.exec(
    `INSERT INTO last_heard (position_id, generation, heard_at) VALUES (?, ?, ?)
ON CONFLICT (position_id) DO UPDATE SET generation = excluded.generation, heard_at = excluded.heard_at
WHERE excluded.generation > last_heard.generation
   OR (excluded.generation = last_heard.generation AND excluded.heard_at > last_heard.heard_at)`,
    [row.position_id, row.generation, row.heard_at],
  );
}

/**
 * When `position`'s session was last heard from, with the generation of the
 * binding heard from, or nothing when no session of it has made contact. The
 * generation may be earlier than the position's current one when the new
 * session has made no contact since: a reader compares it with the binding
 * before reading the time as the current session's. Throws on a row that does
 * not parse: only {@link recordContact} writes the table.
 */
export async function lastHeardFrom(tx: StorageTransaction, position: PositionId): Promise<LastHeard | undefined> {
  const [row] = await tx.query("SELECT position_id, generation, heard_at FROM last_heard WHERE position_id = ?", [
    position,
  ]);
  if (row === undefined) return undefined;
  const parsed = lastHeardRow.safeParse(row);
  if (!parsed.success) {
    throw new Error(`The last contact from position ${position} does not parse:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
