import { z } from "zod";
import { type DeliveryId, deliveryId } from "../delivery-id/delivery-id.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { addDuration, type Duration, duration, type Instant, storedInstant } from "../time/time.ts";

// Work that falls due at a time (#297): a write-side table of the core, `due`,
// with one row for each piece of work, keyed by its kind and the stream it is
// about. A hand-over, an owner's `end-drain`, a drain's expiry and an apply
// that retires a position write a row for its returns in the transaction that
// retires it, so no command leaves its returns unmarked (#330). A drain with a
// limit has a row of its own, for its expiry, which the expiry, or the
// alarm's run of a drain already ended, takes away. A row is taken away once
// its work is done. It only says where to look: whatever runs the work loads
// its own streams and judges by them, so a row that outlives its work decides
// nothing, and running it again changes nothing. It holds no fact of the log
// and is not rebuilt from it: a drain's end whose returns were finished is not
// an event, only the absence of a row.

/**
 * The kinds of work that fall due, about a position or, for collection expiry, a delivery. `returns`: a
 * position has retired, by a drain's end or an apply, and its uncollected mail
 * is to go back to its senders, which the command's operation does at once and
 * the alarm finishes if that run was cut off. `drain`: a position drains with a limit, and its drain
 * expires the millisecond after the last instant it may run, `drainEndsBy`,
 * unless a hand-over or an owner's end comes first (#297). `unasked`: a
 * position has mail waiting, and whether its asks lapsed is to be judged once
 * the mail could have been unattended for `TELL_AFTER`, as
 * `lapseUnasked` does (#14, step 2); a send writes it, and so do an ask
 * that finds mail waiting and a report-in whose binding holds mail, each only
 * where none is marked, but for a report-in, which moves a mark due later
 * than its binding's wait to the end of that wait. `tell`: a position's
 * asks lapsed, and a person is to be told, with the other lapses of its
 * topology gathered, once `TELL_GATHER` has passed, as `tellLapsed` does
 * (#14, step 2, change 4); the lapse writes it. `session_returns`: a
 * later session was bound to a position while mail sent to one of its earlier
 * sessions was open, and that mail is to go back to its senders, as
 * `returnReplacedSessionMail` does (#360, part 4); the binding writes it, due at once,
 * where none is marked, and the run takes it away only once it finds no such
 * mail left. `limit_tell`: a position's send was refused at a limit on
 * sending, the first such refusal for what the limit counts in a day, and a
 * person is to be told, as `tellLimitsReached` does (#381, step 2); the
 * refusal writes it, due `LIMIT_TELL_GATHER`, a minute, after the refusal,
 * where none is marked, and the run takes it
 * away once it finds nothing of the sender's left untold. `wake`: a
 * position's asks lapsed with no session present, and a wake is to be asked
 * for, as `askWake` does (#14, step 3); the lapse writes it, due at once, and
 * the run takes it away in the transaction that records the request, or
 * once it finds none to make, and moves it to the end of the session's
 * presence where a session heard from puts the wake off. `wake_answer`: a wake request is waiting for
 * its answer, and is to be recorded as expired once `WAKE_ANSWER_WAIT` has
 * passed, as `expireWakeAnswer` does; the request writes it, and recording
 * the answer takes it away.
 */
export type DueKind =
  | "collection"
  | "returns"
  | "drain"
  | "unasked"
  | "tell"
  | "session_returns"
  // One per committed standing group join. The stream slot holds its redemption sequence.
  | "standing_join"
  | "limit_tell"
  | "wake"
  | "wake_answer";

/** One piece of work, and the first instant it is due. */
type PositionDue = {
  readonly kind: Exclude<DueKind, "collection">;
  readonly position: PositionId;
  readonly at: Instant;
};
export type Due = PositionDue | { readonly kind: "collection"; readonly delivery: DeliveryId; readonly at: Instant };

/** The first instant at which a receipt would be late. */
export function collectionDueAt(collectBy: Instant): Instant {
  return addDuration(collectBy, ONE_MILLISECOND);
}

/**
 * How long after the work's own time a row for returns falls due: one minute.
 * The command that retires the position, a drain's end or an apply, runs the
 * returns itself straight after it, so the row is only for a run cut off, and an alarm at the same instant would run
 * them twice, the second for nothing. It is also how long `runDue` gives a run
 * before its next call finds what that run left.
 */
export const DUE_RETRY: Duration = oneMinute();

/**
 * When the returns of a position retired at `now` fall due: `DUE_RETRY`
 * after it, since the operation that retired it runs them at once.
 */
export function returnsDueAt(now: Instant): Instant {
  return addDuration(now, DUE_RETRY);
}

/** When a drain whose last instant is `drainEndsBy` falls due to expire: the millisecond after it. */
export function drainDueAt(drainEndsBy: Instant): Instant {
  return addDuration(drainEndsBy, ONE_MILLISECOND);
}

const ONE_MILLISECOND: Duration = constantDuration(1);

/** The most rows one call of the alarm reads and runs. A full page asks to be called again at once. */
export const DUE_PAGE = 100;

function oneMinute(): Duration {
  return constantDuration(60 * 1_000);
}

function constantDuration(milliseconds: number): Duration {
  const made = duration(milliseconds);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

// Every kind, so the compiler asks for a new one here and the reader takes it.
const DUE_KINDS: { readonly [Kind in DueKind]: Kind } = {
  collection: "collection",
  returns: "returns",
  drain: "drain",
  unasked: "unasked",
  tell: "tell",
  session_returns: "session_returns",
  standing_join: "standing_join",
  limit_tell: "limit_tell",
  wake: "wake",
  wake_answer: "wake_answer",
};

const dueRow = z
  .strictObject({
    kind: z.enum(DUE_KINDS),
    stream_id: z.string(),
    due_at: storedInstant,
  })
  .transform(({ kind, stream_id: input, due_at: at }, context): Due => {
    if (kind === "collection") {
      const made = deliveryId(input);
      if (made.ok) return { kind, delivery: made.value, at };
      context.issues.push({ code: "custom", input, message: made.error.code });
    } else {
      const made = positionId(input);
      if (made.ok) return { kind, position: made.value, at };
      context.issues.push({ code: "custom", input, message: made.error.code });
    }
    return z.NEVER;
  });

// The earliest row of any kind, read for its kind first: a row of a kind this
// server knows is then read whole by `dueRow`, so it throws as a bug if it does
// not read, and one of another kind for its time alone.
const anyKindRow = z
  .strictObject({ kind: z.string(), stream_id: z.string(), due_at: storedInstant })
  .transform((row) => ({ kind: row.kind, at: row.due_at }));

function rowOf(due: Due): { readonly kind: DueKind; readonly stream_id: string; readonly due_at: number } {
  return { kind: due.kind, stream_id: due.kind === "collection" ? due.delivery : due.position, due_at: due.at };
}

/**
 * Marks `due` in the caller's transaction. A row for the same kind and stream
 * throws: each piece of work is marked once, by the one command that makes it
 * due, and a retry of that command replays its outcome without marking again,
 * or, for work more than one call can make due, by whichever finds none
 * marked, as `dueAt` says.
 */
export async function markDue(tx: StorageTransaction, due: Due): Promise<void> {
  const row = rowOf(due);
  // The row is read back as the reader reads it before it is written, so no row is stored that a read would refuse.
  dueRow.parse(row);
  await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?)", [row.kind, row.stream_id, row.due_at]);
}

/**
 * Marks `due` in the caller's transaction unless a row for the same kind and
 * stream is marked already, which is kept as it is: for work that any of
 * several commands can make due, and that one run does whole, so a mark
 * already there, due sooner or later, finds the same work, as a binding's
 * `session_returns` mark does (#360, part 4).
 */
export async function markDueUnlessMarked(tx: StorageTransaction, due: Due): Promise<void> {
  const row = rowOf(due);
  dueRow.parse(row);
  await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES (?, ?, ?) ON CONFLICT (kind, stream_id) DO NOTHING", [
    row.kind,
    row.stream_id,
    row.due_at,
  ]);
}

/**
 * When the row for `kind` about `stream` falls due, or nothing when none is
 * marked. Work that more than one command can make due, such as judging a
 * position's unread mail, is marked by whichever finds none marked, and the
 * run that judges it moves it on.
 */
export async function dueAt(
  tx: StorageTransaction,
  work: { readonly kind: DueKind; readonly stream: string },
): Promise<Instant | undefined> {
  const [row, ...rest] = await tx.query("SELECT kind, stream_id, due_at FROM due WHERE kind = ? AND stream_id = ?", [
    work.kind,
    work.stream,
  ]);
  if (rest.length > 0) throw new Error(`More than one ${work.kind} row is marked for ${work.stream}`);
  return row === undefined ? undefined : dueRow.parse(row).at;
}

/** Takes away the row for `kind` about `stream`, once its work is done. Nothing marked changes nothing. */
export async function clearDue(
  tx: StorageTransaction,
  work: { readonly kind: DueKind; readonly stream: string },
): Promise<void> {
  await tx.exec("DELETE FROM due WHERE kind = ? AND stream_id = ?", [work.kind, work.stream]);
}

/**
 * Moves the row for `due` to fall due at `until`, so a later call runs it
 * again: once its work has thrown or a host part has failed it, or its work
 * has found that it falls due later, such as a wake put off for a session
 * heard from. A row the work took away is not there to move.
 */
export async function postponeDue(
  tx: StorageTransaction,
  move: { readonly due: Due; readonly until: Instant },
): Promise<void> {
  const { due, until } = move;
  await tx.exec("UPDATE due SET due_at = ? WHERE kind = ? AND stream_id = ?", [until, due.kind, rowOf(due).stream_id]);
}

// The kinds this server runs, bound into the alarm's reads, so a row
// of a kind a later server wrote is passed over rather than refused (#360).
// Refused, it stopped the alarm for every kind: a server rolled back to, whose
// reader knew fewer kinds, threw as it read its page or the earliest row, and
// returns and drain expiry waited until the rows went (#387). Such a row is
// left as it is, for the server that knows its kind, and wake is still asked
// for it, but never sooner than a retry on: the call it makes runs nothing
// for it, so asking for its time once past would call at once for ever, and
// asking for nothing would leave it with no call when the server that knows
// it comes back, until something else asks wake in the workspace.
const KNOWN_KINDS: readonly DueKind[] = Object.values(DUE_KINDS);
const KNOWN_KIND_NAMES: ReadonlySet<string> = new Set(KNOWN_KINDS);
// `+kind` keeps the reads on `due_by_time`: SQLite, with no statistics, would
// otherwise search the primary key by kind, read every mark and sort them. The
// read of the earliest known row bounds `due_at` below by the earliest row's,
// which no row is before, for the same reason.
const KNOWN_KIND_PLACES = KNOWN_KINDS.map(() => "?").join(", ");

/**
 * At most `limit` rows of a kind this server knows due at or before `now`,
 * earliest first. A row of another kind is passed over, and does not count
 * towards the limit, so a page is never short for it.
 */
export async function readDue(
  tx: StorageTransaction,
  read: { readonly now: Instant; readonly limit: number },
): Promise<readonly Due[]> {
  const rows = await tx.query(
    `SELECT kind, stream_id, due_at FROM due WHERE due_at <= ? AND +kind IN (${KNOWN_KIND_PLACES}) ORDER BY due_at, kind, stream_id LIMIT ?`,
    [read.now, ...KNOWN_KINDS, read.limit],
  );
  return rows.map((row) => dueRow.parse(row));
}

/**
 * Every row of `kind`, due or not, earliest first: what a run that gathers
 * the work of several streams into one, as a telling does, reads.
 */
export async function readDueOf(tx: StorageTransaction, kind: PositionDue["kind"]): Promise<readonly PositionDue[]> {
  const rows = await tx.query("SELECT kind, stream_id, due_at FROM due WHERE kind = ? ORDER BY due_at, stream_id", [
    kind,
  ]);
  return rows.map((row) => {
    const mark = dueRow.parse(row);
    if (mark.kind !== kind) throw new Error("Unexpected work kind");
    return mark;
  });
}

/**
 * When the alarm should next be called, absent when nothing is marked: the
 * earliest time a row of a kind this server knows falls due, or, for a row
 * of another kind, its time but no sooner than `DUE_RETRY` after `now`.
 *
 * It reads the earliest row of any kind first, from the time index, and the
 * earliest of a known kind only when that row's kind is unknown: a known
 * earliest row is the answer, since a row of another kind waits as long or
 * longer once held back to a retry on. So a call where no rollback happened
 * walks no part of the table that holds nothing for it.
 */
export async function earliestDue(
  tx: StorageTransaction,
  read: { readonly now: Instant },
): Promise<Instant | undefined> {
  const [first, ...rest] = await tx.query("SELECT kind, stream_id, due_at FROM due ORDER BY due_at LIMIT 1", []);
  if (rest.length > 0) throw new Error("A read of one row gave more than one");
  if (first === undefined) return undefined;
  const earliest = anyKindRow.parse(first);
  if (KNOWN_KIND_NAMES.has(earliest.kind)) return dueRow.parse(first).at;
  const retry = addDuration(read.now, DUE_RETRY);
  const unknown = earliest.at > retry ? earliest.at : retry;
  // The ORDER BY stays though the bound keeps this read on `due_by_time` in
  // time order: SQL promises no order without it, and a plan that changes
  // would answer with a later mark.
  const [row, ...more] = await tx.query(
    `SELECT kind, stream_id, due_at FROM due WHERE due_at >= ? AND +kind IN (${KNOWN_KIND_PLACES}) ORDER BY due_at, kind, stream_id LIMIT 1`,
    [earliest.at, ...KNOWN_KINDS],
  );
  if (more.length > 0) throw new Error("A read of one row gave more than one");
  if (row === undefined) return unknown;
  const known = dueRow.parse(row).at;
  return unknown < known ? unknown : known;
}
