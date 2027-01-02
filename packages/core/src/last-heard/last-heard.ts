import { z } from "zod";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type SessionLink, sessionLink } from "../session-link/session-link.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { type Duration, duration, type Instant, instant, storedInstant } from "../time/time.ts";

// When the control plane last heard from each position's session: one row per
// position, holding the generation of the binding heard from, the time, and
// when that binding's session last asked for mail, which only a receive under
// its listener's mailbox token records (issue #256), and the web address the
// session gave, where its harness has one, so an owner can go to it (#309). A
// session that works on with its listener gone is still heard from; only the
// time it last asked shows its mail is not read.
// A contact is not an event: it changes no model, and the log would grow with
// every call a session makes. Only what follows from a lapse, wake's, will be
// an event (package 12). The table is a write-side table of the core, not a
// query model: no projector writes it, and a rebuild does not touch it.

/**
 * How long a position's session counts as present after its last contact:
 * 15 minutes. Presence counts it from the time kept plus
 * {@link CONTACT_GRANULARITY}, since the time kept may lag the last contact
 * by up to that much. A listener asks at least every five minutes and the heartbeat
 * hook fires as tools are used, so fifteen covers one long tool call. A
 * constant until wake (package 12) needs it to be a setting.
 */
export const PRESENCE_WINDOW: Duration = fifteenMinutes();

function fifteenMinutes(): Duration {
  const made = duration(15 * 60 * 1_000);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

/**
 * How far a contact must move the time kept for the same generation before it
 * is written: one minute. Every call a session makes is a contact, and a held
 * receive alone is three, so writing each was most of what an idle workspace
 * wrote against the platform's daily allowance of rows (issue #218). The time
 * kept is therefore up to this much behind the session's last contact, which
 * is why presence counts the window from the time kept plus this (see
 * {@link presenceOf}): a position never lapses early, and may read present up
 * to this much late.
 */
export const CONTACT_GRANULARITY: Duration = oneMinute();

/**
 * How far an ask for mail must move the ask kept for the same generation
 * before it is written: five minutes. The ask and the contact are kept in one
 * row, and a session at work calls between its listener's asks, so with the
 * contact's minute the two times could each move a minute apart and write two
 * rows a minute where issue #218 left one. At five minutes a working session
 * writes no more than one row a minute and a fifth, and an idle listener, whose
 * asks are its only calls, writes at most one row more per ask moved, one in
 * five minutes, than its contacts alone would: a receive that moves the ask
 * when the contact is not due writes a row of its own. With a receive every
 * 45 seconds that is 23 rows in half an hour against 21 (found in review);
 * at 30, 60 or 90 seconds the two are equal. The ask kept may lag
 * the last ask by up to this much, so listening counts the window from the ask
 * kept plus this (see {@link listeningOf}): a listener never reads gone early,
 * and may read listening up to this much late (issue #256).
 */
export const ASK_GRANULARITY: Duration = fiveMinutes();

/**
 * How long after the ask kept a binding still listens: {@link PRESENCE_WINDOW}
 * and an {@link ASK_GRANULARITY} more, as {@link listeningOf} reads it. It is
 * one constant so that what else judges by a listener, such as whether mail
 * is unattended, cannot drift from it.
 */
export const LISTENER_WINDOW: Duration = listenerWindow();

function listenerWindow(): Duration {
  const made = duration(PRESENCE_WINDOW + ASK_GRANULARITY);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

function fiveMinutes(): Duration {
  const made = duration(5 * 60 * 1_000);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

function oneMinute(): Duration {
  const made = duration(60 * 1_000);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

/**
 * What a position's last contact says of its current binding: when the
 * binding's session was last heard from, absent when it has not been, and
 * whether it is present. Computed when asked, never stored: it is a
 * conclusion from the last contact and the call's time.
 */
export type Presence = { readonly lastHeardAt?: Instant; readonly present: boolean };

/**
 * The presence of a position whose current binding is `generation` (absent
 * for a position with no session bound), given its last contact `heard`, at
 * `now`. Present means bound, heard from in that generation, and heard from
 * no more than {@link PRESENCE_WINDOW} plus {@link CONTACT_GRANULARITY}
 * before `now`, as the time kept says: the time kept may be up to the
 * granularity behind the session's last contact, so the window is counted
 * from the latest the contact could have been. A contact of an earlier
 * generation is an earlier session's, and says nothing of the current one:
 * no time, and not present. A contact later than `now`, which a call that
 * committed while this one waited can record, is present, with its time as
 * recorded.
 *
 * Throws on a contact of a later generation than the binding, or of any
 * generation for a position never bound: a contact is recorded only for a
 * generation its token proved current, after the binding committed, so read
 * in one transaction with the binding that is corruption.
 */
export function presenceOf(seen: {
  readonly generation: number | undefined;
  readonly heard: LastHeard | undefined;
  readonly now: Instant;
}): Presence {
  const { generation, heard, now } = seen;
  if (heard === undefined) return { present: false };
  if (generation === undefined || heard.generation > generation) {
    throw new Error(
      `Position ${heard.position} was heard from in generation ${heard.generation}, past its binding's ${generation ?? "none"}`,
    );
  }
  if (heard.generation < generation) return { present: false };
  return { lastHeardAt: heard.at, present: now - heard.at <= PRESENCE_WINDOW + CONTACT_GRANULARITY };
}

/**
 * The first moment at which a session last heard from at `lastHeardAt` no
 * longer counts as present, as {@link presenceOf} reads it.
 */
export function presenceEnds(lastHeardAt: Instant): Instant {
  const made = instant(lastHeardAt + PRESENCE_WINDOW + CONTACT_GRANULARITY + 1);
  if (!made.ok) throw new Error(`A presence's end does not parse: ${made.error.code}`);
  return made.value;
}

/** The last contact from one position's session: the generation of its binding, and when. */
export type LastHeard = {
  readonly position: PositionId;
  /** The generation of the binding whose token, or report-in, made the contact. */
  readonly generation: number;
  readonly at: Instant;
  /** The time kept of the binding's last receive; absent when its session has asked for no mail. */
  readonly askedAt?: Instant;
  /** The web address the binding's session last gave; absent when it has given none. */
  readonly link?: SessionLink;
};

/**
 * One contact from a position's session, as a caller rule records it: a
 * `receive` is a receive under the listener's mailbox token, an ask for mail
 * as well as a contact, and any other call, a receive under the session token
 * among them, is a contact alone. `link` is the web address the call
 * carried, absent when it carried none.
 */
export type Contact = {
  readonly position: PositionId;
  readonly generation: number;
  readonly at: Instant;
  readonly kind: "receive" | "other";
  readonly link?: SessionLink;
};

/** When a position's current binding last asked for mail, and whether it still does (see {@link listeningOf}). */
export type Listening = { readonly lastAskedAt?: Instant; readonly listening: boolean };

/**
 * Whether a position's current binding is listening: its session asked for
 * mail no more than {@link LISTENER_WINDOW}, {@link PRESENCE_WINDOW} plus
 * {@link ASK_GRANULARITY}, before `now`, as the ask kept says, since the ask kept may lag the last ask
 * by up to that granularity.
 * A listener asks at least every five minutes, so one that has not asked in
 * that window is gone, whatever else its session calls. An ask of an earlier
 * generation says nothing of the current binding, and a position with no
 * binding listens to nothing. Throws as {@link presenceOf} does on a contact
 * past the binding.
 */
export function listeningOf(seen: {
  readonly generation: number | undefined;
  readonly heard: LastHeard | undefined;
  readonly now: Instant;
}): Listening {
  const { generation, heard, now } = seen;
  if (heard === undefined) return { listening: false };
  if (generation === undefined || heard.generation > generation) {
    throw new Error(
      `Position ${heard.position} was heard from in generation ${heard.generation}, past its binding's ${generation ?? "none"}`,
    );
  }
  if (heard.generation < generation || heard.askedAt === undefined) return { listening: false };
  return {
    lastAskedAt: heard.askedAt,
    listening: now - heard.askedAt <= LISTENER_WINDOW,
  };
}

const lastHeardRow = z
  .strictObject({
    position_id: z.string().transform((input, context) => {
      const made = positionId(input);
      if (made.ok) return made.value;
      context.issues.push({ code: "custom", input, message: made.error.code });
      return z.NEVER;
    }),
    generation: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
    heard_at: storedInstant,
    asked_at: storedInstant.nullable(),
    link: z
      .string()
      .transform((input, context) => {
        const made = sessionLink(input);
        if (made.ok) return made.value;
        context.issues.push({ code: "custom", input, message: made.error.code });
        return z.NEVER;
      })
      .nullable(),
  })
  .transform(
    (row): LastHeard => ({
      position: row.position_id,
      generation: row.generation,
      at: row.heard_at,
      ...(row.asked_at === null ? {} : { askedAt: row.asked_at }),
      ...(row.link === null ? {} : { link: row.link }),
    }),
  );

/**
 * Records a contact from a session, in the caller's transaction, and for a
 * `receive` its ask for mail too. Each time only moves forward within a
 * generation: the contact by {@link CONTACT_GRANULARITY} or more and the ask
 * by {@link ASK_GRANULARITY} or more. A contact less than its granularity
 * after the time kept for the same generation, or at or before it, leaves
 * that time as it is, so a run of calls writes a row a minute, and a working
 * session's asks add a row at most every five minutes. A receive moves both
 * times in the one row when both are due, so a listener whose asks are its
 * only calls writes at most one row more per ask moved, one in five minutes,
 * than before the ask was kept (issue #256), when the ask is due and the
 * contact is not; and a
 * receive that moves the ask moves the contact to it too, by any amount
 * forward, since the row is written anyway. A
 * later generation replaces the row whatever its times, and keeps no ask
 * unless the contact is one, since a new binding starts its own record; a
 * contact from an earlier generation than the row's writes nothing, so an
 * earlier session's times are never read as a later one's. Contacts can
 * arrive out of order, a held receive's ask beside a heartbeat, so the rule
 * is kept by the statement itself, not by the caller.
 *
 * A contact that carries a link keeps it for its generation, and writes the
 * row when the link differs from the one kept, whether or not a time is due:
 * a session gives the same link with every call, so this writes once. One
 * that carries none leaves the link kept as it is, since a call from a hook
 * or a shell without the harness's environment is the same session still. A
 * later generation's contact keeps only the link it carries, so an earlier
 * session's address is never shown as a later one's (#309).
 *
 * The caller has already checked that the generation was the position's
 * current one. The row goes through the reader's parser first, so a row is
 * never written that could not be read; throws, writing nothing, if it does
 * not parse.
 */
export async function recordContact(tx: StorageTransaction, contact: Contact): Promise<void> {
  const row = {
    position_id: contact.position,
    generation: contact.generation,
    heard_at: contact.at,
    asked_at: contact.kind === "receive" ? contact.at : null,
    link: contact.link ?? null,
  };
  const readable = lastHeardRow.safeParse(row);
  if (!readable.success) {
    throw new Error(
      `A contact from position ${contact.position} could not be read back:\n${z.prettifyError(readable.error)}`,
    );
  }
  // Every expression of SET reads the row as it was, so each time's test
  // compares with the time kept, and the generation is compared before it
  // changes. The WHERE writes nothing when neither time would move and no
  // link is taken. A link is taken from a contact no earlier than the time
  // kept, which then moves to it, so a contact stamped before the time kept
  // does not put back the link a later one replaced; a first link is taken
  // whenever it comes. That is all it promises. The time kept can lag the
  // last contact by up to a minute, since a contact with the link kept may
  // write nothing, and the time is the server's at the call, not when the
  // process read its address, so a listener or heartbeat started with an
  // older address that calls after the change is the later contact and
  // writes it back, until the next contact with the newer one. Both need a
  // session's address to change within a generation, which an address taken
  // from a harness's session id does not.
  await tx.exec(
    `INSERT INTO last_heard (position_id, generation, heard_at, asked_at, link) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (position_id) DO UPDATE SET
  generation = excluded.generation,
  heard_at = CASE
    WHEN excluded.generation > last_heard.generation OR excluded.heard_at >= last_heard.heard_at + ?
    THEN excluded.heard_at
    WHEN excluded.asked_at IS NOT NULL AND (last_heard.asked_at IS NULL OR excluded.asked_at >= last_heard.asked_at + ?)
    THEN MAX(last_heard.heard_at, excluded.heard_at)
    WHEN excluded.link IS NOT NULL AND excluded.link IS NOT last_heard.link AND (last_heard.link IS NULL OR excluded.heard_at >= last_heard.heard_at)
    THEN MAX(last_heard.heard_at, excluded.heard_at)
    ELSE last_heard.heard_at END,
  asked_at = CASE
    WHEN excluded.generation > last_heard.generation THEN excluded.asked_at
    WHEN excluded.asked_at IS NOT NULL AND (last_heard.asked_at IS NULL OR excluded.asked_at >= last_heard.asked_at + ?)
    THEN excluded.asked_at ELSE last_heard.asked_at END,
  link = CASE
    WHEN excluded.generation > last_heard.generation THEN excluded.link
    WHEN excluded.link IS NOT NULL AND excluded.link IS NOT last_heard.link AND (last_heard.link IS NULL OR excluded.heard_at >= last_heard.heard_at) THEN excluded.link
    ELSE last_heard.link END
WHERE excluded.generation > last_heard.generation
   OR (excluded.generation = last_heard.generation AND (
     excluded.heard_at >= last_heard.heard_at + ?
     OR (excluded.asked_at IS NOT NULL AND (last_heard.asked_at IS NULL OR excluded.asked_at >= last_heard.asked_at + ?))
     OR (excluded.link IS NOT NULL AND excluded.link IS NOT last_heard.link AND (last_heard.link IS NULL OR excluded.heard_at >= last_heard.heard_at))))`,
    // Each granularity is bound once for each place it is read, by position
    // alone, which every host's SQL takes.
    [
      row.position_id,
      row.generation,
      row.heard_at,
      row.asked_at,
      row.link,
      CONTACT_GRANULARITY,
      ASK_GRANULARITY,
      ASK_GRANULARITY,
      CONTACT_GRANULARITY,
      ASK_GRANULARITY,
    ],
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
export async function lastHeardFrom(
  tx: Pick<StorageTransaction, "query">,
  position: PositionId,
): Promise<LastHeard | undefined> {
  const [row] = await tx.query(
    "SELECT position_id, generation, heard_at, asked_at, link FROM last_heard WHERE position_id = ?",
    [position],
  );
  if (row === undefined) return undefined;
  const parsed = lastHeardRow.safeParse(row);
  if (!parsed.success) {
    throw new Error(`The last contact from position ${position} does not parse:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Read the page in one statement without retrieving any session addresses. */
export async function pageContacts(
  tx: StorageTransaction,
  positions: readonly PositionId[],
): Promise<ReadonlyMap<PositionId, LastHeard>> {
  const rows = await tx.query(
    "SELECT position_id, generation, heard_at, asked_at, NULL AS link FROM last_heard WHERE position_id IN (SELECT value FROM json_each(?))",
    [JSON.stringify(positions)],
  );
  return new Map(
    rows.map((row) => {
      const heard = lastHeardRow.parse(row);
      return [heard.position, heard] as const;
    }),
  );
}
