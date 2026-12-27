import { markUnasked } from "../ask-lapse/ask-lapse.ts";
import { clearDue, DUE_RETRY, dueAt, postponeDue, readDueOf } from "../due/due.ts";
import { readStream } from "../event-store/event-store.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { readUnread, type Unread } from "../inbox/inbox.ts";
import { type LastHeard, lastHeardFrom, listeningOf, presenceOf } from "../last-heard/last-heard.ts";
import { load, parseEvent } from "../model/model.ts";
import { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { Telling, ToldPosition, ToldWake } from "../tell-people/tell-people.ts";
import { addDuration, type Instant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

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
 * at a glance. The telling's `positions` still lists every one.
 */
export const TELL_LINE_NAMED = 20;

/**
 * The longest link a telling's line shows, as {@link linkShown} writes it:
 * 300 characters. A longer one is left out of the line, though `positions`
 * still carries it, so with {@link TELL_LINE_NAMED} the line's length has a
 * bound: a session's link may be 2048 characters, and three times that once
 * encoded.
 */
export const TELL_LINK_SHOWN = 300;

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
 * moment: one no session holds, one bound since its lapse, or one that
 * asked since, is told of no more, and its mark goes in that read, which
 * marks its unread mail, if any, to be judged again, since its lapse no
 * longer stands. Reading its mail does not end a lapse, so the rest are told
 * whatever they read since, with the mail waiting now, none included, and
 * whether the session is present now, never what it was at the lapse. A
 * mark another run's telling took is not there, and one a refused telling
 * moved a retry on is not due, and in either case the run does nothing, so
 * a channel that is down is called once a run, not once for each mark the
 * alarm read before the move.
 * Another position whose stream fails to read is left out with its mark as
 * it is and given to `passedOver`, for the host to log, so it holds back no
 * telling of the rest, as the alarm's run holds back no mark after one that
 * throws; the run's own position failing to read throws, and the alarm's run
 * passes over its mark.
 *
 * The host is given the telling outside any transaction. Once it has taken
 * it, the told positions' marks go; when it fails, they are moved a retry
 * on and its error is thrown again, which the alarm's run takes as the
 * mark's own failure, not as a host part's fault that ends the run, so
 * other work due in the run still runs once the host gives up, later by as
 * long as the host waited. A run cut off after the host took the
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
    kind: "lapse",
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
      // Both are thrown, the host's first and as the cause, and the move's message is in this one's own, since a
      // host's log may read an error's message and cause and not an `AggregateError`'s `errors`.
      const said = moveError instanceof Error ? moveError.message : typeof moveError;
      throw new AggregateError(
        [error, moveError],
        `The host refused a telling, and moving its marks failed too: ${said}`,
        { cause: error },
      );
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
// be told has its mark taken away here, and its unread mail marked `unasked`.
async function gather(
  tx: StorageTransaction,
  run: { readonly position: PositionId; readonly now: Instant; readonly passedOver: (mark: TellPassedOver) => void },
): Promise<Gathered | undefined> {
  const { position, now, passedOver } = run;
  // A mark another run's telling took is gone, and one a refused telling moved a retry on is not due yet: the
  // alarm's page was read before that move, and telling again here would call the channel once for each mark.
  const ownAt = await dueAt(tx, { kind: "tell", stream: position });
  if (ownAt === undefined || ownAt > now) return undefined;
  const { model } = await load(tx, Position, position);
  // A `tell` mark is written only with a lapse, which a position no apply created cannot record.
  if (model.state.status === "absent") throw new Error(`Position ${position} is marked to be told and has no stream`);
  const { topology } = model.state;
  const told: ToldPosition[] = [];
  for (const mark of await readDueOf(tx, "tell")) {
    // Another position whose wake is still to be asked is left for its own telling, which runs after the wake: told
    // here, its mark would go, and the wake's answer would reach no telling.
    if (mark.position !== position && (await dueAt(tx, { kind: "wake", stream: mark.position })) !== undefined)
      continue;
    const read = await readMark(tx, { position: mark.position, own: mark.position === position, now, passedOver });
    if (read.kind === "passed_over" || read.model.state.status === "absent") continue;
    if (read.model.state.topology !== topology) continue;
    if (read.told !== undefined) {
      told.push(read.told);
      continue;
    }
    // Its lapse no longer stands: an ask, a new binding or a retirement ended it. An ask marks whatever mail waits
    // in the transaction that records it, but a report-in marks it in a transaction after the one that bound, so a
    // report-in cut off between the two leaves the mail unmarked; marking it here is what judges it again.
    await clearDue(tx, { kind: "tell", stream: mark.position });
    await markUnasked(tx, { position: mark.position, now });
  }
  told.sort((a, b) => KEY_ORDER.compare(a.key, b.key));
  return { topology, told };
}

type MarkRead =
  | { readonly kind: "read"; readonly model: Position; readonly told?: ToldPosition }
  | { readonly kind: "passed_over" };

// One mark's position, loaded and read as it is to be told. Another position
// than the run's own whose events or kept rows do not parse, or whose reading
// throws, is passed over and given to `passedOver`; the run's own throws, as
// its mark is the alarm's to pass over. A refusal from storage is thrown
// either way.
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
  const passOver = (error: unknown): MarkRead => {
    if (own) throw error;
    passedOver({ position, error });
    return { kind: "passed_over" };
  };
  // A refusal from storage is a host part's fault, which ends the run, not a position to pass over; a row storage
  // gave that does not parse is the position's. So the reads go through a transaction that notes a refusal.
  const refused: { met: boolean } = { met: false };
  const noting = notingRefusals(tx, refused);
  try {
    const stored = await readStream(noting, { kind: Position.streamKind, id: position });
    const model = Position.fromEvents(stored.map((event) => parseEvent(Position, event)));
    const generation = model.heldBy();
    if (generation === undefined) return { kind: "read", model };
    const heard = await lastHeardFrom(noting, position);
    const unread = await readUnread(noting, { position, generation });
    const told = toldAs({ position, model, generation, heard, unread, now });
    return told === undefined ? { kind: "read", model } : { kind: "read", model, told };
  } catch (error) {
    if (refused.met) throw error;
    return passOver(error);
  }
}

// `tx` as a mark's reads are given it, which notes in `refused` each statement storage refused.
export function notingRefusals(tx: StorageTransaction, refused: { met: boolean }): StorageTransaction {
  const noted = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      refused.met = true;
      throw error;
    }
  };
  return {
    exec: (sql, params) => noted(() => tx.exec(sql, params)),
    query: (sql, params) => noted(() => tx.query(sql, params)),
  };
}

function toldAs(seen: {
  readonly position: PositionId;
  readonly model: Position;
  readonly generation: number;
  readonly heard: LastHeard | undefined;
  readonly unread: Unread;
  readonly now: Instant;
}): ToldPosition | undefined {
  const { position, model, generation, heard, unread, now } = seen;
  const lapse = model.lapseToTell({ ...(heard === undefined ? {} : { heard }), now });
  // A lapse stands until an ask, whatever was read since, so the mail now may be none.
  if (lapse === undefined) return undefined;
  const presence = presenceOf({ generation, heard, now });
  const { lastAskedAt } = listeningOf({ generation, heard, now });
  // The link is the binding's own only when its contact is: an earlier session's says nothing of this one.
  const link = heard !== undefined && heard.generation === generation ? heard.link : undefined;
  const wake = toldWake(model);
  return {
    position,
    key: lapse.key,
    team: lapse.team,
    role: lapse.role,
    generation,
    ...(presence.lastHeardAt === undefined ? {} : { lastHeardAt: presence.lastHeardAt }),
    present: presence.present,
    ...(lastAskedAt === undefined ? {} : { askedAt: lastAskedAt }),
    ...(unread.kind === "none" ? { unread: 0 } : { unread: unread.count, unreadSince: unread.oldestAt }),
    ...(link === undefined ? {} : { link }),
    ...(wake === undefined ? {} : { wake }),
  };
}

function toldWake(model: Position): ToldWake | undefined {
  const wake = model.wakeOfLapse();
  if (wake === undefined) return undefined;
  const { requestedAt, answer } = wake;
  // An answer recorded after the expiry is the later fact, and the one told.
  if (answer !== undefined) {
    if (answer.kind === "accepted") return { requestedAt, kind: "accepted" };
    return answer.reason.kind === "not_applicable"
      ? { requestedAt, kind: "not_applicable" }
      : { requestedAt, kind: "rejected", code: answer.reason.code };
  }
  return wake.expiredAt === undefined ? { requestedAt, kind: "waiting" } : { requestedAt, kind: "expired" };
}

/**
 * The telling's line for a person. It says only what is known at the run's
 * moment: a session present is at work but not asking for its mail, and one
 * not present is named by when it was last heard from, since it may be gone
 * or open and waiting for its person; it never says a session stopped. It
 * names at most {@link TELL_LINE_NAMED} positions, in key order, and counts
 * the rest, and it gives a session's link as {@link linkShown} writes it,
 * leaving out one longer than {@link TELL_LINK_SHOWN}.
 */
export function tellingText(telling: {
  readonly topology: TopologyName;
  readonly told: readonly ToldPosition[];
  readonly now: Instant;
}): string {
  const { topology, told, now } = telling;
  const what =
    told.length === 1
      ? "1 position has no session asking for its mail"
      : `${told.length} positions have no session asking for their mail`;
  const parts = told.slice(0, TELL_LINE_NAMED).map((each) => {
    const messages = each.unread === 1 ? "1 message" : `${each.unread} messages`;
    const waiting =
      each.unreadSince === undefined
        ? "no message waiting now"
        : `${messages} waiting for ${timeSince(now, each.unreadSince)}`;
    const session = each.present
      ? "its session is at work, but not asking for its mail"
      : each.lastHeardAt === undefined
        ? "its session has not been heard from: open it, it may be waiting for you"
        : `its session was last heard from ${timeSince(now, each.lastHeardAt)} ago: open it, it may be waiting for you`;
    const shown = each.link === undefined ? undefined : linkShown(each.link);
    const link = shown === undefined || shown.length > TELL_LINK_SHOWN ? "" : ` at ${shown}`;
    return `${each.key}: ${waiting}; ${session}${link}${each.wake === undefined ? "" : `; ${wakeWords(each.wake, now)}`}`;
  });
  const rest = told.length - parts.length;
  if (rest > 0) parts.push(rest === 1 ? "and 1 more position" : `and ${rest} more positions`);
  return `In topology ${topology}, ${what}. ${parts.join(". ")}.`;
}

/** A wake's clause in the line: it claims only what was recorded, never that a session started. */
function wakeWords(wake: ToldWake, now: Instant): string {
  const asked = `a wake was asked for ${timeSince(now, wake.requestedAt)} ago`;
  switch (wake.kind) {
    case "waiting":
      return `${asked}, with no answer yet`;
    case "accepted":
      return `${asked}, and its provider took the request`;
    case "not_applicable":
      return `${asked}, and its method does not apply to it`;
    case "rejected":
      return `${asked}, and its provider refused it: ${wake.code}`;
    case "expired":
      return `${asked}, and had no answer`;
    default:
      return unreachable(wake);
  }
}

// Characters kept out of a link's path, query and fragment in the line: `<`,
// `>` and `|` make a Slack link or a mention of another text, `[`, `]`, `(`
// and `)` a Markdown link, `@` a mention (`@everyone` and `@here` in Discord,
// `@channel` and `@all` in Mattermost and Rocket.Chat, `@room` in Matrix),
// and a backtick, a quote, braces and a caret are not a URL's own there. The
// rest of a link's visible ASCII is a URL's own character or a percent sign,
// so the line holds no markup that makes a link or a mention. `*`, `_` and
// `~` pass, and a chat may read them as bold, italic or struck through: they
// can restyle the line and no more. `#` and
// `~` may also name a channel (`~town-square` in Mattermost), a reference
// that tells no one; `#` begins the fragment, which encoding would change.
const NOT_SHOWN_PLAIN = /[<>|[\]()`"{}^@]/g;

// The scheme and host a session's link begins with, up to its path, query or
// fragment, which is left as it is: an IPv6 host is in brackets, which must
// stay. `sessionLink` refuses a user name or password that is not empty, but
// an empty one passes, so `https://@everyone/` and `https://:@channel/` check:
// the user part, up to the last `@` before the path, is left out, as a URL
// parser leaves an empty one out, and what remains is the host alone. The
// URL parser refuses `<`, `>`, `|`, `^` and brackets in a host but for an
// IPv6 address's, so a host carries no link or mention; `(`, `)`, a
// backtick, a quote and braces may pass there, and can restyle the line and
// no more. The check is not made stricter instead, since `last_heard` reads
// each kept link back through it, and a row that holds such a link would
// then fail to parse.
const SCHEME_AND_AUTHORITY = /^(https:\/\/)([^/?#]*)/;
const USER_PART = /^.*@/;

/**
 * A session's link as a telling's line shows it: an empty user part left
 * out, and each character after the host that makes a link or a mention in
 * chat markup, or that a URL holds there only encoded, percent-encoded, so a
 * session's link cannot carry a link or a mention into a person's channel.
 * The link was checked as visible ASCII beginning `https://` and a host, and
 * the host is left as it is, so the line names the host the session gave; a
 * site may read an encoded character as other than the one it stands for, so
 * the page it opens may not be the one the session's own link opens.
 */
export function linkShown(link: string): string {
  const [authority = "", scheme = "", userAndHost = ""] = SCHEME_AND_AUTHORITY.exec(link) ?? [];
  const rest = link.slice(authority.length);
  const shownRest = rest.replace(
    NOT_SHOWN_PLAIN,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return scheme + userAndHost.replace(USER_PART, "") + shownRest;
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
