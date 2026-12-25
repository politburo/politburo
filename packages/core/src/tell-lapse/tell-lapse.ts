import { clearDue, DUE_RETRY, dueAt, markDue, postponeDue, readDueOf } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { readUnread } from "../inbox/inbox.ts";
import { ASK_GRANULARITY, lastHeardFrom, listeningOf, presenceOf } from "../last-heard/last-heard.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Telling, ToldPosition } from "../tell-people/tell-people.ts";
import { addDuration, type Duration, duration, type Instant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";

// Telling a person that sessions stopped asking for their mail (#14, step 2,
// change 4). A recorded `PositionAskLapsed` marks its position `tell`, due
// `TELL_GATHER` later; the alarm's run of the first such mark of a topology
// gathers every `tell` mark of that topology, due or not, reads each
// position as it stands at the run's own moment, and gives the host one
// telling for them all.

/**
 * How long a lapse's telling waits to gather the other lapses of its
 * topology: {@link ASK_GRANULARITY}, five minutes, and a {@link DUE_RETRY}
 * more. Sessions that stop asking together have asks kept up to the
 * granularity apart, so their lapses are recorded over as long, and one
 * telling takes them all.
 */
const KEY_ORDER = new Intl.Collator("en", { numeric: true });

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
 * earliest mark at its end, so the caller need ask nothing of it.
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

/** What one run of a `tell` mark did: told the host of `positions`, or found no one to tell. */
export type TellRun = { readonly kind: "told"; readonly positions: readonly PositionId[] } | { readonly kind: "none" };

type Gathered = {
  readonly topology: TopologyName;
  readonly told: readonly ToldPosition[];
};

/**
 * Run `position`'s `tell` mark, as the alarm finds it due. A read in a
 * transaction of its own finds the position's topology and gathers every
 * `tell` mark of a position in it, due yet or not, so the lapses recorded
 * over {@link TELL_GATHER} go in one telling. Each position is read at the
 * run's moment: one no session holds, one bound since its lapse, one that
 * asked since, or one whose mail is all read, is told of no more, and its
 * mark goes in that read; for the rest the telling says whether the
 * session is present now, never what it was at the lapse. A mark another
 * run's telling took is not there, and the run does nothing.
 *
 * The host is given the telling outside any transaction. Once it has taken
 * it, the told positions' marks go; when it fails, they are moved a retry
 * on and its error is thrown again, so the alarm's run counts it as a host
 * part's fault. A run cut off after the host took the telling and before the
 * marks went tells it again at the next call, which the host's contract
 * allows.
 */
export async function tellLapsed(
  host: Pick<Host, "storage" | "tellPeople">,
  call: { readonly position: PositionId; readonly context: CallContext },
): Promise<TellRun> {
  const { position, context } = call;
  const now = context.now;
  const gathered = await host.storage.transaction((tx) => gather(tx, { position, now }));
  if (gathered === undefined || gathered.told.length === 0) return { kind: "none" };
  const telling: Telling = {
    topology: gathered.topology,
    positions: gathered.told,
    text: tellingText({ ...gathered, now }),
  };
  const positions = gathered.told.map((told) => told.position);
  try {
    await host.tellPeople.tell(telling);
  } catch (error) {
    const until = addDuration(now, DUE_RETRY);
    await host.storage.transaction(async (tx) => {
      // One after another: calls on one storage transaction are never made together.
      for (const each of positions) await postponeDue(tx, { due: { kind: "tell", position: each, at: now }, until });
    });
    throw error;
  }
  await host.storage.transaction(async (tx) => {
    for (const each of positions) await clearDue(tx, { kind: "tell", stream: each });
  });
  return { kind: "told", positions };
}

// The read before a telling: the topology of the mark run, and what each
// position of it with a `tell` mark is to be told as. A position no longer to
// be told has its mark taken away here.
async function gather(
  tx: StorageTransaction,
  run: { readonly position: PositionId; readonly now: Instant },
): Promise<Gathered | undefined> {
  const { position, now } = run;
  if ((await dueAt(tx, { kind: "tell", stream: position })) === undefined) return undefined;
  const { model } = await load(tx, Position, position);
  // A `tell` mark is written only with a lapse, which a position no apply created cannot record.
  if (model.state.status === "absent") throw new Error(`Position ${position} is marked to be told and has no stream`);
  const { topology } = model.state;
  const told: ToldPosition[] = [];
  for (const mark of await readDueOf(tx, "tell")) {
    const { model: each } = await load(tx, Position, mark.position);
    if (each.state.status === "absent" || each.state.topology !== topology) continue;
    const found = await toldAs(tx, { position: mark.position, model: each, now });
    if (found === undefined) await clearDue(tx, { kind: "tell", stream: mark.position });
    else told.push(found);
  }
  // By key, a counted position's number read as a number, so a team's tenth
  // follows its second; the collator is fixed to one locale, so the order
  // does not change with the host's.
  told.sort((a, b) => KEY_ORDER.compare(a.key, b.key));
  return { topology, told };
}

async function toldAs(
  tx: StorageTransaction,
  seen: { readonly position: PositionId; readonly model: Position; readonly now: Instant },
): Promise<ToldPosition | undefined> {
  const { position, model, now } = seen;
  const heard = await lastHeardFrom(tx, position);
  const lapse = model.lapseToTell({ ...(heard === undefined ? {} : { heard }), now });
  if (lapse === undefined) return undefined;
  const { generation } = lapse;
  const unread = await readUnread(tx, { position, generation });
  if (unread.kind === "none") return undefined;
  const presence = presenceOf({ generation, heard, now });
  const { lastAskedAt } = listeningOf({ generation, heard, now });
  // The link is the binding's own only when its contact is: an earlier session's says nothing of this one.
  const link = heard !== undefined && heard.generation === generation ? heard.link : undefined;
  return {
    position,
    key: lapse.key,
    team: lapse.team,
    role: lapse.role,
    generation,
    ...(presence.lastHeardAt === undefined ? {} : { lastHeardAt: presence.lastHeardAt }),
    present: presence.present,
    ...(lastAskedAt === undefined ? {} : { askedAt: lastAskedAt }),
    unread: unread.count,
    unreadSince: unread.oldestAt,
    ...(link === undefined ? {} : { link }),
  };
}

/**
 * The telling's line for a person. It says only what is known at the run's
 * moment: a session present is at work but not asking for its mail, and one
 * not present is named by when it was last heard from, since it may be gone
 * or open and waiting for its person; it never says a session stopped.
 */
export function tellingText(telling: {
  readonly topology: TopologyName;
  readonly told: readonly ToldPosition[];
  readonly now: Instant;
}): string {
  const { topology, told, now } = telling;
  const what = told.length === 1 ? "1 position has" : `${told.length} positions have`;
  const parts = told.map((each) => {
    const messages = each.unread === 1 ? "1 message" : `${each.unread} messages`;
    const waiting = `${messages} waiting for ${timeSince(now, each.unreadSince)}`;
    const session = each.present
      ? "its session is at work, but not asking for its mail"
      : each.lastHeardAt === undefined
        ? "its session has not been heard from: open it, it may be waiting for you"
        : `its session was last heard from ${timeSince(now, each.lastHeardAt)} ago: open it, it may be waiting for you`;
    const link = each.link === undefined ? "" : ` (${each.link})`;
    return `${each.key}: ${waiting}; ${session}${link}`;
  });
  return `In topology ${topology}, ${what} mail that no session asked for. ${parts.join(". ")}.`;
}

// How long from `since` to `now`, in hours and minutes, as a person reads it;
// under a minute is said as such, and a time after `now`, which a contact
// that committed while the run read can give, reads as none.
function timeSince(now: Instant, since: Instant): string {
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  if (minutes === 0) return "less than a minute";
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
}
