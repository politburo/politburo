import { markUnasked } from "../ask-lapse/ask-lapse.ts";
import { clearDue, DUE_RETRY, dueAt, postponeDue, readDueOf } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { readUnread } from "../inbox/inbox.ts";
import { lastHeardFrom, listeningOf, presenceOf } from "../last-heard/last-heard.ts";
import { load } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Telling, ToldPosition } from "../tell-people/tell-people.ts";
import { addDuration, type Instant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";

// Telling a person that sessions stopped asking for their mail (#14, step 2,
// change 4). A recorded `PositionAskLapsed` marks its position `tell`, due
// `TELL_GATHER` later; the alarm's run of the first such mark of a topology
// gathers every `tell` mark of that topology, due or not, reads each
// position as it stands at the run's own moment, and gives the host one
// telling for them all.

// By key, a counted position's number read as a number, so a team's tenth
// follows its second; the collator is fixed to one locale, so the order does
// not change with the host's.
const KEY_ORDER = new Intl.Collator("en", { numeric: true });

/**
 * The most positions a telling's line names: 20. The rest are counted, so a
 * topology whose sessions all stopped together gives a line a person reads
 * at a glance, and one whose length the host's channel takes. The telling's
 * `positions` still lists every one.
 */
export const TELL_LINE_NAMED = 20;

/** What one run of a `tell` mark did: told the host of `positions`, or found no one to tell. */
export type TellRun = { readonly kind: "told"; readonly positions: readonly PositionId[] } | { readonly kind: "none" };

/** A position whose `tell` mark another position's run passed over, its stream failing to read, and what was thrown. */
export type TellPassedOver = { readonly position: PositionId; readonly error: unknown };

type Gathered = {
  readonly topology: TopologyName;
  readonly told: readonly ToldPosition[];
};

/**
 * Run `position`'s `tell` mark, as the alarm finds it due. A read in a
 * transaction of its own finds the position's topology and gathers every
 * `tell` mark of a position in it, due yet or not, so the lapses recorded
 * over `TELL_GATHER` go in one telling. Each position is read at the run's
 * moment: one no session holds, one bound since its lapse, one that asked
 * since, or one whose lapse's mail was read, is told of no more, and its
 * mark goes in that read, which marks its unread mail, if any, to be judged
 * again, since its lapse no longer stands; for the rest the telling says
 * whether the session is present now, never what it was at the lapse. A
 * mark another run's telling took is not there, and the run does nothing.
 * Another position whose stream fails to read is left out with its mark as
 * it is and given to `passedOver`, for the host to log, so it holds back no
 * telling of the rest, as the alarm's run holds back no mark after one that
 * throws; the run's own position failing to read throws, and the alarm's run
 * passes over its mark.
 *
 * The host is given the telling outside any transaction. Once it has taken
 * it, the told positions' marks go; when it fails, they are moved a retry
 * on and its error is thrown again, which the alarm's run takes as the
 * mark's own failure, not as a host part's fault that ends the run, so a
 * channel that is down holds back no other work due. A run cut off after the host took the
 * telling and before the marks went tells it again at the next call, which
 * the host's contract allows.
 */
export async function tellLapsed(
  host: Pick<Host, "storage" | "tellPeople">,
  call: {
    readonly position: PositionId;
    readonly context: CallContext;
    readonly passedOver: (mark: TellPassedOver) => void;
  },
): Promise<TellRun> {
  const { position, context, passedOver } = call;
  const now = context.now;
  const gathered = await host.storage.transaction((tx) => gather(tx, { position, now, passedOver }));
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
    try {
      await host.storage.transaction(async (tx) => {
        // One after another: calls on one storage transaction are never made together.
        for (const each of positions) await postponeDue(tx, { due: { kind: "tell", position: each, at: now }, until });
      });
    } catch (moveError) {
      // Both are thrown, the host's first, so the log still says why the telling was refused.
      throw new AggregateError([error, moveError], "The host refused a telling, and moving its marks failed too", {
        cause: error,
      });
    }
    throw error;
  }
  await host.storage.transaction(async (tx) => {
    for (const each of positions) await clearDue(tx, { kind: "tell", stream: each });
  });
  return { kind: "told", positions };
}

// The read before a telling: the topology of the mark run, and what each
// position of it with a `tell` mark is to be told as. A position no longer to
// be told has its mark taken away here, and its unread mail marked to be
// judged again.
async function gather(
  tx: StorageTransaction,
  run: { readonly position: PositionId; readonly now: Instant; readonly passedOver: (mark: TellPassedOver) => void },
): Promise<Gathered | undefined> {
  const { position, now, passedOver } = run;
  if ((await dueAt(tx, { kind: "tell", stream: position })) === undefined) return undefined;
  const { model } = await load(tx, Position, position);
  // A `tell` mark is written only with a lapse, which a position no apply created cannot record.
  if (model.state.status === "absent") throw new Error(`Position ${position} is marked to be told and has no stream`);
  const { topology } = model.state;
  const told: ToldPosition[] = [];
  for (const mark of await readDueOf(tx, "tell")) {
    const read = await readMark(tx, { position: mark.position, own: mark.position === position, now, passedOver });
    if (read.kind === "passed_over" || read.model.state.status === "absent") continue;
    if (read.model.state.topology !== topology) continue;
    if (read.told !== undefined) {
      told.push(read.told);
      continue;
    }
    await clearDue(tx, { kind: "tell", stream: mark.position });
    // Its lapse no longer stands, so mail it still has waiting, which came after the lapse's, is judged afresh.
    await markUnasked(tx, { position: mark.position, now });
  }
  told.sort((a, b) => KEY_ORDER.compare(a.key, b.key));
  return { topology, told };
}

type MarkRead =
  | { readonly kind: "read"; readonly model: Position; readonly told?: ToldPosition }
  | { readonly kind: "passed_over" };

// One mark's position, loaded and read as it is to be told. Another position
// than the run's own whose reading throws is passed over and given to
// `passedOver`; the run's own throws, as its mark is the alarm's to pass over.
async function readMark(
  tx: StorageTransaction,
  mark: {
    readonly position: PositionId;
    readonly own: boolean;
    readonly now: Instant;
    readonly passedOver: (mark: TellPassedOver) => void;
  },
): Promise<MarkRead> {
  const { position, own, now, passedOver } = mark;
  try {
    const { model } = await load(tx, Position, position);
    if (model.state.status === "absent") return { kind: "read", model };
    const told = await toldAs(tx, { position, model, now });
    return told === undefined ? { kind: "read", model } : { kind: "read", model, told };
  } catch (error) {
    if (own) throw error;
    passedOver({ position, error });
    return { kind: "passed_over" };
  }
}

async function toldAs(
  tx: StorageTransaction,
  seen: { readonly position: PositionId; readonly model: Position; readonly now: Instant },
): Promise<ToldPosition | undefined> {
  const { position, model, now } = seen;
  const generation = model.heldBy();
  if (generation === undefined) return undefined;
  const heard = await lastHeardFrom(tx, position);
  const unread = await readUnread(tx, { position, generation });
  const lapse = model.lapseToTell({ ...(heard === undefined ? {} : { heard }), now, unread });
  // A lapse stands only while mail waits, so `unread` holds some whenever there is one.
  if (lapse === undefined || unread.kind === "none") return undefined;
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
 * or open and waiting for its person; it never says a session stopped. It
 * names at most {@link TELL_LINE_NAMED} positions, in key order, and counts
 * the rest, and it gives a session's link as {@link linkShown} writes it.
 */
export function tellingText(telling: {
  readonly topology: TopologyName;
  readonly told: readonly ToldPosition[];
  readonly now: Instant;
}): string {
  const { topology, told, now } = telling;
  const what = told.length === 1 ? "1 position has" : `${told.length} positions have`;
  const parts = told.slice(0, TELL_LINE_NAMED).map((each) => {
    const messages = each.unread === 1 ? "1 message" : `${each.unread} messages`;
    const waiting = `${messages} waiting for ${timeSince(now, each.unreadSince)}`;
    const session = each.present
      ? "its session is at work, but not asking for its mail"
      : each.lastHeardAt === undefined
        ? "its session has not been heard from: open it, it may be waiting for you"
        : `its session was last heard from ${timeSince(now, each.lastHeardAt)} ago: open it, it may be waiting for you`;
    const link = each.link === undefined ? "" : ` at ${linkShown(each.link)}`;
    return `${each.key}: ${waiting}; ${session}${link}`;
  });
  const rest = told.length - parts.length;
  if (rest > 0) parts.push(rest === 1 ? "and 1 more position" : `and ${rest} more positions`);
  return `In topology ${topology}, ${what} unread mail and no session asking for it. ${parts.join(". ")}.`;
}

// Characters a URL may hold only percent-encoded, or that no chat reads as
// part of a link, kept out of the line: `<`, `>` and `|` make a Slack link of
// another text, `[`, `]`, `(` and `)` a Markdown one, and a backtick, a quote,
// braces and a caret are not a URL's own. Everything else of a link's visible
// ASCII is a URL's own character or a percent sign, so the line holds the link
// a reader opens and nothing that chat markup reads.
const NOT_SHOWN_PLAIN = /[<>|[\]()`"{}^]/g;

/**
 * A session's link as a telling's line shows it: each character that chat
 * markup reads, or that a URL holds only encoded, percent-encoded, so a
 * session's link cannot carry markup into a person's channel. The link was
 * checked as visible ASCII beginning `https://` and a host, so what is left
 * is that same link to the browser that opens it.
 */
export function linkShown(link: string): string {
  return link.replace(NOT_SHOWN_PLAIN, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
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
