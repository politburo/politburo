import { z } from "zod";
import { clearDue, DUE_RETRY, type Due, dueAt, markDue, markDueUnlessMarked, postponeDue } from "../due/due.ts";
import { commandId, type StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { type Handler, handle } from "../handler/handler.ts";
import type { Host } from "../host/host.ts";
import { readUnread } from "../inbox/inbox.ts";
import { ASK_GRANULARITY, lastHeardFrom, listeningOf } from "../last-heard/last-heard.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import { load, parseEvent } from "../model/model.ts";
import { type LapseAsk, Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err } from "../result/result.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import { addDuration, type Duration, duration, type Instant } from "../time/time.ts";
import { type Attendance, attendanceOf, TELL_AFTER } from "../unattended/unattended.ts";
import { WorkspaceClosing } from "../workspace-closing/workspace-closing.ts";

// Judging whether a position's asks lapsed with mail waiting (#14, step 2,
// change 3). The alarm runs a position's `unasked` mark; the run reads the
// position, its last contact and its unread mail, judges them by
// `attendanceOf`, as the owner's list does, and records `PositionAskLapsed`
// once the mail has been unattended for `TELL_AFTER`, and marks the position
// `tell` in the same transaction, for the telling of a person that
// `tellLapsed` makes (change 4).

/**
 * How long a lapse's telling waits to gather the other lapses of its
 * topology: {@link ASK_GRANULARITY}, five minutes, and a {@link DUE_RETRY}
 * more. Sessions that stop asking together have asks kept up to the
 * granularity apart, so their lapses are recorded over as long, and one
 * telling takes them all.
 */
export const TELL_GATHER: Duration = gatherFor(ASK_GRANULARITY + DUE_RETRY);

function gatherFor(milliseconds: number): Duration {
  const made = duration(milliseconds);
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}

/**
 * Marks `position` to be told of its lapse, recorded at `lapsedAt`, in the
 * lapse's transaction: due {@link TELL_GATHER} after it, unless a mark is
 * there, which a lapse whose telling has not yet run left, and which stands
 * for both. Says when the mark is due. The lapse's own run asks wake for the
 * earliest mark at its end, so the caller need ask nothing of it. It sits
 * with the lapse, not with the telling, since the telling marks unread mail
 * to be judged again, and the two folders would otherwise import each other.
 */
export async function markTell(
  tx: StorageTransaction,
  lapsed: { readonly position: PositionId; readonly lapsedAt: Instant },
): Promise<Instant> {
  const marked = await dueAt(tx, { kind: "tell", stream: lapsed.position });
  if (marked !== undefined) return marked;
  const at = addDuration(lapsed.lapsedAt, TELL_GATHER);
  await markDue(tx, { kind: "tell", position: lapsed.position, at });
  return at;
}

/** Why a lapse is refused, as the position's decision gives it. */
type LapseRefusal =
  | { readonly code: "position_unknown" }
  | { readonly code: "position_session_not_bound" }
  | { readonly code: "position_retired" }
  | { readonly code: "position_attended" }
  | { readonly code: "position_ask_lapse_recent" }
  | { readonly code: "position_ask_lapse_told" };

type StoredLapseRefusal = LapseRefusal & { readonly position: PositionId };

const LAPSE_REFUSALS: { readonly [Code in LapseRefusal["code"]]: Code } = {
  position_unknown: "position_unknown",
  position_session_not_bound: "position_session_not_bound",
  position_retired: "position_retired",
  position_attended: "position_attended",
  position_ask_lapse_recent: "position_ask_lapse_recent",
  position_ask_lapse_told: "position_ask_lapse_told",
};

const lapseRefusal: z.ZodType<StoredLapseRefusal> = z.strictObject({
  code: z.enum(LAPSE_REFUSALS),
  position: storedPositionId,
});

const lapseAskHandler: Handler<LapseAsk, StoredLapseRefusal> = {
  name: "LapseAsk",
  error: lapseRefusal,
  // The workspace's stream is read for when it was last opened again (#455, part 2), and never written.
  streams: (command) => ({
    reads: [Position.stream(command.position), WorkspaceClosing.stream()],
    writes: [Position.stream(command.position)],
  }),
  writeIndexes: async (tx, { command, context, events }) => {
    await markTell(tx, { position: command.position, lapsedAt: context.now });
    // A lapse with no session present asks for a wake, at once (#14, step 3). A mark a run left, its offers
    // having thrown, finds the same lapse, so it is kept as it is.
    for (const each of events) {
      const event = parseEvent(Position, each);
      if (event.type === "PositionAskLapsed" && !event.payload.present) {
        await markDueUnlessMarked(tx, { kind: "wake", position: command.position, at: context.now });
      }
    }
  },
  async decide(models, command, context) {
    const { model } = await models.load(Position, command.position);
    const openedAt = (await models.load(WorkspaceClosing, WorkspaceClosing.id)).model.lastOpenedAt();
    const decided = model.lapseAsk({ ...command, ...(openedAt === undefined ? {} : { openedAt }) }, context);
    if (decided.ok) return decided;
    switch (decided.error.code) {
      case "position_unknown":
      case "position_session_not_bound":
      case "position_retired":
      case "position_attended":
      case "position_ask_lapse_recent":
      case "position_ask_lapse_told":
        return err({ code: decided.error.code, position: command.position });
      default:
        throw new Error(`A lapse of a position's asks was refused as ${decided.error.code} for ${command.position}`);
    }
  },
};

/**
 * When a position whose unread mail stands as `attendance`, held by a session
 * bound at `boundAt`, falls due to be judged: `TELL_AFTER` after the mail is,
 * or would be, unattended, or after the binding where that is later, as
 * `Position.lapseAsk` waits. Mail still attended is judged that long after
 * the moment it would stop being, so a listener that keeps asking moves the
 * mark on, and a lapse is judged at the first instant it could be recorded.
 */
export function unaskedDueAt(judged: {
  readonly attendance: Exclude<Attendance, { readonly kind: "nothing_unread" }>;
  readonly boundAt: Instant;
}): Instant {
  const { attendance, boundAt } = judged;
  const unattended = attendance.kind === "attended" ? attendance.from : attendance.since;
  return addDuration(boundAt > unattended ? boundAt : unattended, TELL_AFTER);
}

/**
 * Marks `position`'s unread mail to be judged, in the caller's transaction,
 * unless a mark is there, at the moment `unaskedDueAt` gives for what is
 * unread now; says when the mark is due, the one it wrote or the one it
 * found, for the caller to ask of wake once it commits, or nothing when no
 * mark is there. Giving a mark found as well is what lets a caller whose
 * first ask of wake was lost have the alarm called for at its next call.
 * Judged `afresh`, as a report-in is, it works the moment out even where a
 * mark is there, and moves a mark due later to it: only a new binding can
 * bring the moment earlier, since an ask moves it later and a read leaves the
 * alarm to find, and a mark the replaced session's asks had moved on would
 * otherwise stand for the new session, whose wait starts at its binding. A send marks for each position it reached,
 * and a listener's ask for its own session, its `generation`, which may be one
 * a later binding replaced; the ask is the first after a telling, or after
 * mail a mark no longer covered, as one at a position no session held. A
 * position no session holds marks nothing, nor does one whose lapse is
 * recorded with no ask since, whatever it read since: a told position rings
 * no alarm until it asks again (the lead's ruling on #14, 25 Dec 2026, and
 * the owners' the same day, that reading mail does not end a lapse). The checks go cheapest first,
 * so an ask that finds a mark, or no mail, reads no position.
 */
export async function markUnasked(
  tx: StorageTransaction,
  seen: {
    readonly position: PositionId;
    readonly now: Instant;
    readonly generation?: number;
    readonly judged?: "afresh";
  },
): Promise<Instant | undefined> {
  const { position, now, generation, judged } = seen;
  const marked = await dueAt(tx, { kind: "unasked", stream: position });
  if (marked !== undefined && judged !== "afresh") return marked;
  if (generation !== undefined && (await readUnread(tx, { position, now, generation })).kind === "none") return marked;
  const { model } = await load(tx, Position, position);
  const held = model.heldBy();
  if (held === undefined || (generation !== undefined && held !== generation)) return marked;
  const heard = await lastHeardFrom(tx, position);
  const unread = await readUnread(tx, { position, now, generation: held });
  const watch = model.unaskedWatch({ ...(heard === undefined ? {} : { heard }), now });
  if (watch === undefined) return marked;
  const attendance = attendanceOf({
    unread,
    listening: listeningOf({ generation: watch.generation, heard, now }),
    now,
  });
  if (attendance.kind === "nothing_unread") return marked;
  const due: Due = { kind: "unasked", position, at: unaskedDueAt({ attendance, boundAt: watch.boundAt }) };
  if (marked !== undefined && marked <= due.at) return marked;
  if (marked !== undefined) await clearDue(tx, { kind: "unasked", stream: position });
  await markDue(tx, due);
  return due.at;
}

/**
 * Marks the mail each binding among a report-in's `events` holds, judged
 * afresh from the binding, as {@link markUnasked} says: the report-in
 * handlers' write-side rows, written in the binding's own transaction, so a
 * call cut off once the binding commits still leaves its mail to be judged
 * (the gap recorded on #14). Wake is asked for the mark by the contact the
 * report-in route records after it (`heardFrom`, since a report-in has no
 * token and so no caller rule), which finds it; a call cut off before that leaves the
 * mark for the next call that finds it to ask of wake, as a send's or a
 * listener's does.
 */
export async function markBoundMail(
  tx: StorageTransaction,
  written: { readonly events: readonly StoredEvent[]; readonly now: Instant },
): Promise<void> {
  // One after another: calls on one storage transaction are never made together.
  for (const each of written.events) {
    if (each.stream.kind !== Position.streamKind) continue;
    const event = parseEvent(Position, each);
    if (event.type !== "SessionBound") continue;
    await markUnasked(tx, {
      position: storedPositionId.parse(each.stream.id),
      generation: event.payload.generation,
      now: written.now,
      judged: "afresh",
    });
  }
}

/**
 * The earliest of the `unasked` marks of `positions`, or nothing when none is
 * marked: what a send asks of wake once it commits, whether its own command
 * or an earlier one wrote the mark, since asking again changes nothing.
 */
export async function earliestUnasked(
  tx: StorageTransaction,
  positions: readonly PositionId[],
): Promise<Instant | undefined> {
  let earliest: Instant | undefined;
  // One after another: calls on one storage transaction are never made together.
  for (const position of positions) {
    const at = await dueAt(tx, { kind: "unasked", stream: position });
    if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
  }
  return earliest;
}

/** What one judging of a position's mail did: recorded a lapse, moved its mark to `until`, or took it away. */
export type UnaskedJudged =
  | { readonly kind: "lapsed" }
  | { readonly kind: "moved"; readonly until: Instant }
  | { readonly kind: "cleared" };

type Read =
  | { readonly kind: "done"; readonly judged: UnaskedJudged }
  | { readonly kind: "lapse"; readonly command: Omit<LapseAsk, "commandId"> };

/**
 * Judge whether `position`'s asks lapsed with mail waiting, as the alarm finds
 * its `unasked` mark due. A read in a transaction of its own takes the
 * position's current binding, its last contact and its unread mail, since a
 * handler declares its streams before it loads and the decision does no I/O.
 * Nothing unread, a position no session holds, or one whose lapse is
 * recorded with no ask since, takes the mark away; mail not yet unattended
 * for `TELL_AFTER` moves it to the first moment it could be. Otherwise the
 * lapse is a command of its own, under an id from the call context, and the
 * mark goes in a transaction after it. The command carries the contact and
 * the unread mail the read found, so an ask or a receipt between the read and
 * the command is not seen by it: the lapse is recorded from the reading, and
 * the ask moves the told position on as any later ask does. A lapse recorded,
 * or one refused as already told, retired or no longer bound, takes the mark
 * away, so a told position rings no alarm until it asks again (the lead's
 * ruling on #14, 25 Dec 2026). A refusal as recent can come only from a
 * session bound between, whose wait starts at its binding: it moves the mark
 * a retry on, so the next run reads that binding afresh. A run cut off before
 * the mark went is run again, and finds the lapse told.
 */
export async function lapseUnasked(
  host: Pick<Host, "storage" | "wake">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<UnaskedJudged> {
  const { position, context } = call;
  const now = context.now;
  const read = await host.storage.transaction(async (tx): Promise<Read> => {
    const { model } = await load(tx, Position, position);
    const generation = model.heldBy();
    const heard = await lastHeardFrom(tx, position);
    const unread = generation === undefined ? undefined : await readUnread(tx, { position, now, generation });
    const watch =
      unread === undefined ? undefined : model.unaskedWatch({ ...(heard === undefined ? {} : { heard }), now });
    if (generation === undefined || unread === undefined || watch === undefined) {
      await clearDue(tx, { kind: "unasked", stream: position });
      return { kind: "done", judged: { kind: "cleared" } };
    }
    // Waited from the workspace's last opening where that is later, as the decision waits (#455, part 2).
    const openedAt = (await load(tx, WorkspaceClosing, WorkspaceClosing.id)).model.lastOpenedAt();
    const boundAt = openedAt !== undefined && watch.boundAt < openedAt ? openedAt : watch.boundAt;
    const attendance = attendanceOf({ unread, listening: listeningOf({ generation, heard, now }), now });
    if (attendance.kind === "nothing_unread") {
      await clearDue(tx, { kind: "unasked", stream: position });
      return { kind: "done", judged: { kind: "cleared" } };
    }
    const until = unaskedDueAt({ attendance, boundAt });
    if (now < until) {
      await postponeDue(tx, { due: { kind: "unasked", position, at: now }, until });
      return { kind: "done", judged: { kind: "moved", until } };
    }
    return { kind: "lapse", command: { position, ...(heard === undefined ? {} : { heard }), unread } };
  });
  if (read.kind === "done") {
    if (read.judged.kind === "moved") await host.wake.callAt(read.judged.until);
    return read.judged;
  }
  const made = commandId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  const handled = await handle(host.storage, {
    handler: lapseAskHandler,
    command: { ...read.command, commandId: made.value },
    context,
  });
  if (!handled.ok && handled.error.position !== position) {
    throw new Error(`A new command id ${made.value} was handled for another position`);
  }
  // The decision judges the reading the command carries at the read's time, so
  // mail the read found unattended is unattended to it: only the binding it
  // loads can differ from the read's.
  if (!handled.ok && handled.error.code === "position_attended") {
    throw new Error(`Mail the read found unattended was judged attended for ${position}`);
  }
  if (!handled.ok && handled.error.code === "position_ask_lapse_recent") {
    const until = addDuration(now, DUE_RETRY);
    await host.storage.transaction((tx) => postponeDue(tx, { due: { kind: "unasked", position, at: now }, until }));
    await host.wake.callAt(until);
    return { kind: "moved", until };
  }
  // An ask after the read found this mark there and wrote none, so the mark
  // taken away is written again, in the same transaction, for a position that
  // asked since its lapse and still has mail waiting; a told position with no
  // ask since, or one no session holds, is marked by nothing.
  // The lapse's `tell` mark needs no ask of its own: the alarm's run asks for
  // the earliest mark once its work is done, and its retry, asked before it
  // works, covers a run cut off first.
  const again = await host.storage.transaction(async (tx) => {
    await clearDue(tx, { kind: "unasked", stream: position });
    return markUnasked(tx, { position, now });
  });
  if (again !== undefined) await host.wake.callAt(again);
  return handled.ok ? { kind: "lapsed" } : { kind: "cleared" };
}
