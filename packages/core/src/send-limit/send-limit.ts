import type { MessageKind } from "../message-kind/message-kind.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { PersonRole } from "../role-bindings/role-bindings.ts";
import { addDuration, type Duration, duration, type Instant, instant } from "../time/time.ts";
import {
  LIMIT_NAMES,
  type LimitName,
  type LimitValue,
  type NormalisedTopology,
  type TeamLimits,
} from "../topology-document/topology-document.ts";
import type { TeamPath } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The limits on what a session sends (#25, #377, #381): whether one send
// passes, judged from a snapshot of the counts, the send and the time. It is
// pure: it reads no storage, and the counts it is given are the only facts it
// knows, so the index that keeps them (part 2 of #381) and the send's
// decision that reads them (part 3) can change without it. A person's send is
// never judged, since a person's sends are never limited. A refusal promises
// nothing: the time it gives is when the counts it was given let this send
// through, if nothing else is sent before then.

/** The bounds a session's sends are held to: the core's constants, in one place. */
export const SEND_LIMITS = {
  /**
   * Deliveries from the sender to positions in the clock's minute, directives
   * included and nothing exempt: the first line of defence, which stops a
   * runaway loop at once and clears by itself (the maintainer's ruling on
   * #381, 26 Dec 2026). It is fixed: no topology overrides it.
   */
  senderPerMinute: 30,
  /** A pair's deliveries to a position with no receipt acked and not returned. */
  mailNotTaken: 50,
  /** Messages from the sender to one recipient in the last hour. */
  pairPerHour: 120,
  /** Messages between a sender and one recipient, either way, in the last day. */
  pairPerDay: 2_500,
  /** Deliveries from the sender to positions in the last hour. */
  senderPerHour: 300,
  /** Deliveries from the sender to positions in the last day, directives included (26 Dec 2026, #381). */
  senderPerDay: 4_000,
} as const;

/**
 * The bounds, as {@link judgeSend} is given them: for a send, what
 * {@link limitsFor} works out, which is infinity for a limit set to `none`.
 */
export type SendLimits = { readonly [Bound in keyof typeof SEND_LIMITS]: number };

/** The name each limit a topology may set takes in {@link SEND_LIMITS}. */
const BOUND_OF: Readonly<Record<LimitName, Exclude<keyof SendLimits, "senderPerMinute">>> = {
  pair_per_hour: "pairPerHour",
  pair_per_day: "pairPerDay",
  sender_per_hour: "senderPerHour",
  sender_per_day: "senderPerDay",
  mail_not_taken: "mailNotTaken",
};

/** Where a topology's file sets limits: its top level, or a team by its path. */
export type LimitPlace = { readonly kind: "topology" } | { readonly kind: "team"; readonly team: TeamPath };

/**
 * What one limit is at a place in one version of a topology, and what gives
 * it: a setting at the place itself, the nearest team above that sets it, the
 * top level, or, where nothing sets it, {@link SEND_LIMITS}.
 */
export type LimitStanding =
  | { readonly kind: "set"; readonly value: LimitValue }
  | { readonly kind: "team"; readonly team: TeamPath; readonly value: LimitValue }
  | { readonly kind: "topology"; readonly value: LimitValue }
  | { readonly kind: "default"; readonly value: number };

// The part of a normalised topology the limits are read from.
export type LimitsDocument = Pick<NormalisedTopology, "limits" | "teamLimits">;

/** The setting `document` makes of `name` at `place` itself, absent where it makes none there. */
export function ownSetting(document: LimitsDocument, place: LimitPlace, name: LimitName): LimitValue | undefined {
  switch (place.kind) {
    case "topology":
      return document.limits?.[name];
    case "team":
      return document.teamLimits?.find((each) => each.team === place.team)?.limits[name];
    default:
      return unreachable(place);
  }
}

/**
 * What `name` is at `place` by `document`: the nearest setting wins, the
 * place's own, then each team above it, then the document's top level, then
 * {@link SEND_LIMITS} (#381, step 3). The one rule both a send's bounds
 * ({@link limitsFor}) and a plan's words for a change of limits read, so the
 * two cannot disagree.
 */
export function limitStanding(document: LimitsDocument, place: LimitPlace, name: LimitName): LimitStanding {
  const own = ownSetting(document, place, name);
  if (own !== undefined) return { kind: "set", value: own };
  if (place.kind === "team") {
    // A longer path that is a prefix of the place's is a nearer team above it.
    let nearest: TeamLimits | undefined;
    for (const each of document.teamLimits ?? []) {
      const sets = each.limits[name] !== undefined && place.team.startsWith(`${each.team}/`);
      if (sets && (nearest === undefined || each.team.length > nearest.team.length)) nearest = each;
    }
    const value = nearest?.limits[name];
    if (nearest !== undefined && value !== undefined) return { kind: "team", team: nearest.team, value };
    const top = document.limits?.[name];
    if (top !== undefined) return { kind: "topology", value: top };
  }
  return { kind: "default", value: SEND_LIMITS[BOUND_OF[name]] };
}

/**
 * A limit a document's own setting raises: a value above its default in
 * {@link SEND_LIMITS}, or `none`, at the top level or in a team (#470).
 */
export type RaisedLimit = {
  readonly place: LimitPlace;
  readonly limit: LimitName;
  readonly value: LimitValue;
  readonly default: number;
};

/**
 * A plan's or an apply's refusal of a document that raises a limit where the
 * caller may not raise them, or where the host cannot tell now whether they
 * may (#470). Neither is a rule of the log: both turn on a standing the host
 * gives, so neither is stored, and the same command goes through once the
 * standing allows it.
 */
export type LimitRaiseRefusal =
  | ({ readonly code: "limit_not_yours_to_raise" } & RaisedLimit)
  | { readonly code: "limit_raise_unknown" };

/**
 * The first setting `document` makes above its limit's default, or `none`:
 * the top level's first, then each team's in the document's order of teams,
 * within a place in {@link LIMIT_NAMES}' order. Absent where every setting is
 * at or below its default. The default is read here at each judging, so a
 * later change to one moves the bound with it. Every limit is a bound a
 * higher value loosens, so "above" means the same for all five.
 */
export function raisedLimit(document: LimitsDocument): RaisedLimit | undefined {
  const places: readonly LimitPlace[] = [
    { kind: "topology" },
    ...(document.teamLimits ?? []).map(({ team }): LimitPlace => ({ kind: "team", team })),
  ];
  for (const place of places) {
    for (const limit of LIMIT_NAMES) {
      const value = ownSetting(document, place, limit);
      const ceiling = SEND_LIMITS[BOUND_OF[limit]];
      if (value !== undefined && (value === "none" || value > ceiling))
        return { place, limit, value, default: ceiling };
    }
  }
  return undefined;
}

/**
 * The refusal of `document` by a caller who raises limits as `raises` says,
 * or absent where it goes on: a caller who may (`yes`), or one given no
 * standing, as a host with no people but its owner gives, sets what they
 * like; one who may not (`no`) is refused the first limit raised; one the
 * host cannot judge now (`unknown`) waits only where a limit is raised.
 */
export function limitRaiseRefusal(
  document: LimitsDocument,
  raises: "yes" | "no" | "unknown" | undefined,
): LimitRaiseRefusal | undefined {
  if (raises === undefined || raises === "yes") return undefined;
  const raised = raisedLimit(document);
  if (raised === undefined) return undefined;
  switch (raises) {
    case "no":
      return { code: "limit_not_yours_to_raise", ...raised };
    case "unknown":
      return { code: "limit_raise_unknown" };
    default:
      return unreachable(raises);
  }
}

/**
 * The bounds a session in `team` is held to by `document`, each limit as
 * {@link limitStanding} finds it there. `none` is no bound, which no count
 * reaches. The minute's bound is never set, so it is always the constant's.
 * The caller chooses the document: for a draining sender, that of the version
 * it drains from, which holds its team.
 */
export function limitsFor(document: LimitsDocument, team: TeamPath): SendLimits {
  const limits: { -readonly [Bound in keyof SendLimits]: number } = { ...SEND_LIMITS };
  for (const name of LIMIT_NAMES) {
    const { value } = limitStanding(document, { kind: "team", team }, name);
    limits[BOUND_OF[name]] = value === "none" ? Number.POSITIVE_INFINITY : value;
  }
  return limits;
}

/** The clock's minute the minute's bound counts in, and the stretch the counts are kept by. */
export const LIMIT_MINUTE: Duration = fixed(duration(60 * 1_000));

/** The hour the hour's bounds count over. */
export const LIMIT_HOUR: Duration = fixed(duration(60 * 60 * 1_000));

/** The day the day's bounds count over. */
export const LIMIT_DAY: Duration = fixed(duration(24 * 60 * 60 * 1_000));

/**
 * Some sends or deliveries counted at one time: one send at the time it was
 * made, or the sends of a stretch counted together at the last instant of
 * the stretch, so they leave a window no earlier than the last of them does.
 */
export type Counted = { readonly at: Instant; readonly count: number };

/**
 * How the sender stands to a position it sends to, by the topology's grants:
 * `directs_one_way` when the sender may direct the position and the position
 * may not direct the sender back, which is when a directive is never refused
 * for the pair's day (the owners' ruling on #377, 25 Dec 2026).
 */
export type Directing = "directs_one_way" | "not_one_way";

/** One recipient of the send, with what is counted for its pair. Older counts than the windows are passed over. */
export type RecipientCounts =
  | {
      readonly kind: "position";
      readonly position: PositionId;
      readonly directing: Directing;
      /** The sender's deliveries to the position with no receipt acked and not returned, however old. */
      readonly notTaken: number;
      /** The sender's messages to the position. */
      readonly sent: readonly Counted[];
      /** The position's messages to the sender, which the pair's day counts too. */
      readonly received: readonly Counted[];
    }
  | {
      readonly kind: "person_role";
      readonly role: PersonRole;
      /** The sender's messages to the role, which alone the pair's day counts: a person's sends are never counted. */
      readonly sent: readonly Counted[];
    };

/** What is judged: a session's send, the counts for it and the time. */
export type SendToJudge = {
  readonly kind: MessageKind;
  /** Every recipient the send addresses, one or more; a send that passes a bound for any is refused whole. */
  readonly recipients: readonly RecipientCounts[];
  /** The sender's deliveries to positions; a send to a person role makes none that count. */
  readonly deliveries: readonly Counted[];
  readonly at: Instant;
  readonly limits: SendLimits;
};

/** A recipient a pair's limit was reached for, as the send addressed it. */
export type LimitedAddressee =
  | { readonly kind: "position"; readonly position: PositionId }
  | { readonly kind: "person_role"; readonly role: PersonRole };

/**
 * A send refused at a bound. A rate's refusal gives the time this send
 * could next pass by the counts it was judged on. At the pair's day,
 * `directivePasses` says that the same send as a directive would pass, which
 * is so when every bound the send reached is the pair's day for a recipient
 * the sender directs one way.
 */
export type SendLimitReached =
  | {
      readonly code: "send_limit_reached";
      readonly limit: "mail_not_taken";
      readonly bound: number;
      readonly recipient: LimitedAddressee;
    }
  | {
      readonly code: "send_limit_reached";
      readonly limit: "pair_per_hour";
      readonly bound: number;
      readonly recipient: LimitedAddressee;
      readonly nextAt: Instant;
    }
  | {
      readonly code: "send_limit_reached";
      readonly limit: "pair_per_day";
      readonly bound: number;
      readonly recipient: LimitedAddressee;
      readonly nextAt: Instant;
      readonly directivePasses?: true;
    }
  | {
      readonly code: "send_limit_reached";
      readonly limit: "sender_per_minute" | "sender_per_hour" | "sender_per_day";
      readonly bound: number;
      readonly nextAt: Instant;
    };

/** A rate reached: every refusal but mail not taken, each with its time. */
type RateReached = Exclude<SendLimitReached, { readonly limit: "mail_not_taken" }>;

/** Mail not taken reached: the one refusal that gives no time. */
type NotTakenReached = Extract<SendLimitReached, { readonly limit: "mail_not_taken" }>;

/** The minute's bound reached, named before anything else the send reaches. */
type MinuteReached = Exclude<SendLimitReached, { readonly recipient: LimitedAddressee }> & {
  readonly limit: "sender_per_minute";
};

/**
 * What a send reaches: the minute's bound apart, since it is named first, and
 * mail not taken apart, since no time frees it.
 */
type Reached = {
  readonly minute?: MinuteReached;
  readonly notTaken: readonly NotTakenReached[];
  readonly rates: readonly RateReached[];
};

/**
 * Whether a session's send passes every bound. The minute's bound is reported
 * before anything else, since it is the first line of defence and clears by
 * itself; it names no recipient, since it counts what the sender sent to
 * every position, so its time is the latest of the sender's own rates the
 * send reached, the minute's included, the first time a send to any position
 * might pass. A pair's rate is left out of it: one recipient's day would
 * otherwise keep the sender from every other position for hours, and the
 * same send may still be refused at that time for its pair, or for mail not
 * taken, which no time frees. Mail not taken is reported next, before any other rate, since no
 * time frees it. Of the rates reached, the one
 * whose time is latest is reported, so the time given is the earliest at
 * which every rate the send reached lets it through; between equal times,
 * the first in the order of the recipients and of the table in the design.
 *
 * Throws when a send's own deliveries are more than a bound allows, which no
 * time would free: a send has one addressee today, and a send to several
 * must bound how many it addresses before it is judged. Throws too for a
 * send with no recipient, for one that names a recipient twice, which would
 * pass that pair's bounds while the sender's counted both, and for counts
 * the index could never hold: a count of no sends, or of a part of one,
 * would let a send past a bound.
 */
export function judgeSend(send: SendToJudge): Result<undefined, SendLimitReached> {
  if (send.recipients.length === 0) throw new RangeError("A send to judge has no recipient");
  const addressed = new Set<string>();
  for (const recipient of send.recipients) {
    const key = recipient.kind === "position" ? `position:${recipient.position}` : `person_role:${recipient.role}`;
    if (addressed.has(key)) throw new RangeError("A send to judge names one recipient twice");
    addressed.add(key);
  }
  for (const counted of countsOf(send)) {
    if (!Number.isInteger(counted.count) || counted.count < 1) {
      throw new RangeError(`A count of ${String(counted.count)} sends is not one the index holds`);
    }
  }
  const { minute, notTaken, rates } = limitsReached(send);
  if (minute !== undefined) {
    const nextAt = rates.reduce(
      (kept, limit) => (limit.limit.startsWith("sender_") && limit.nextAt > kept ? limit.nextAt : kept),
      minute.nextAt,
    );
    return err({ ...minute, nextAt });
  }
  const told = notTaken[0];
  if (told !== undefined) return err(told);
  const first = rates[0];
  if (first === undefined) return ok(undefined);
  const latest = rates.reduce((kept, limit) => (limit.nextAt > kept.nextAt ? limit : kept), first);
  // A directive refused here is not exempt, so it would be refused as a
  // directive too: only an inform can learn that a directive passes. Mail not
  // taken does not depend on the kind, and none was reached, so only the
  // rates are asked again, and the minute's, which a directive reaches as an
  // inform does, was not reached either.
  if (latest.limit === "pair_per_day" && limitsReached({ ...send, kind: "direct" }).rates.length === 0) {
    return err({ ...latest, directivePasses: true });
  }
  return err(latest);
}

function countsOf(send: SendToJudge): readonly Counted[] {
  const counts: Counted[] = [...send.deliveries];
  for (const recipient of send.recipients) {
    switch (recipient.kind) {
      case "position":
        if (!Number.isInteger(recipient.notTaken) || recipient.notTaken < 0) {
          throw new RangeError(`${String(recipient.notTaken)} deliveries not taken is not a count the index holds`);
        }
        counts.push(...recipient.sent, ...recipient.received);
        break;
      case "person_role":
        counts.push(...recipient.sent);
        break;
      default:
        unreachable(recipient);
    }
  }
  return counts;
}

function limitsReached(send: SendToJudge): Reached {
  const notTaken: NotTakenReached[] = [];
  const reached: RateReached[] = [];
  const { limits, at } = send;
  let positions = 0;
  for (const recipient of send.recipients) {
    const addressee = addresseeOf(recipient);
    switch (recipient.kind) {
      case "position": {
        positions += 1;
        if (recipient.notTaken + 1 > limits.mailNotTaken) {
          notTaken.push({
            code: "send_limit_reached",
            limit: "mail_not_taken",
            bound: limits.mailNotTaken,
            recipient: addressee,
          });
        }
        break;
      }
      case "person_role":
        break;
      default:
        unreachable(recipient);
    }
    const hour = rateReached({ counted: recipient.sent, window: LIMIT_HOUR, adding: 1, bound: limits.pairPerHour, at });
    if (hour !== undefined) {
      reached.push({
        code: "send_limit_reached",
        limit: "pair_per_hour",
        bound: limits.pairPerHour,
        recipient: addressee,
        nextAt: hour,
      });
    }
    if (!exemptFromPairDay(send.kind, recipient)) {
      const both = recipient.kind === "position" ? [...recipient.sent, ...recipient.received] : recipient.sent;
      const day = rateReached({ counted: both, window: LIMIT_DAY, adding: 1, bound: limits.pairPerDay, at });
      if (day !== undefined) {
        reached.push({
          code: "send_limit_reached",
          limit: "pair_per_day",
          bound: limits.pairPerDay,
          recipient: addressee,
          nextAt: day,
        });
      }
    }
  }
  let minute: MinuteReached | undefined;
  if (positions > 0) {
    const minuteAt = minuteReached({
      deliveries: send.deliveries,
      adding: positions,
      bound: limits.senderPerMinute,
      at,
    });
    if (minuteAt !== undefined) {
      minute = {
        code: "send_limit_reached",
        limit: "sender_per_minute",
        bound: limits.senderPerMinute,
        nextAt: minuteAt,
      };
    }
    const hour = rateReached({
      counted: send.deliveries,
      window: LIMIT_HOUR,
      adding: positions,
      bound: limits.senderPerHour,
      at,
    });
    if (hour !== undefined) {
      reached.push({ code: "send_limit_reached", limit: "sender_per_hour", bound: limits.senderPerHour, nextAt: hour });
    }
    const day = rateReached({
      counted: send.deliveries,
      window: LIMIT_DAY,
      adding: positions,
      bound: limits.senderPerDay,
      at,
    });
    if (day !== undefined) {
      reached.push({ code: "send_limit_reached", limit: "sender_per_day", bound: limits.senderPerDay, nextAt: day });
    }
  }
  return { ...(minute === undefined ? {} : { minute }), notTaken, rates: reached };
}

/**
 * When the minute's bound is reached, the first instant of the next clock
 * minute, when the minute's count starts again from nothing. It counts the
 * deliveries whose time falls in the clock minute that holds `at`: the index
 * keeps the sender's deliveries a row a clock minute, counted at the minute's
 * last instant, so the minute's row is read whole and no row is added for
 * it. A clock minute, not the last sixty seconds, so the bound never refuses
 * a send for longer than a minute.
 */
function minuteReached(rate: {
  readonly deliveries: readonly Counted[];
  readonly adding: number;
  readonly bound: number;
  readonly at: Instant;
}): Instant | undefined {
  if (rate.adding > rate.bound) {
    throw new RangeError(`A send of ${rate.adding} is more than the bound of ${rate.bound} allows`);
  }
  const minute = Math.floor(rate.at / LIMIT_MINUTE);
  const total = rate.deliveries
    .filter((counted) => Math.floor(counted.at / LIMIT_MINUTE) === minute)
    .reduce((sum, counted) => sum + counted.count, 0);
  if (total + rate.adding <= rate.bound) return undefined;
  return addDuration(fixed(instant(minute * LIMIT_MINUTE)), LIMIT_MINUTE);
}

// A directive to a position the sender directs one way still counts towards
// the pair's day, through the recipient's own counts, but is never refused
// for it: otherwise a worker that had sent its 2,500 would stop its lead
// directing it for the rest of the day.
function exemptFromPairDay(kind: MessageKind, recipient: RecipientCounts): boolean {
  return kind === "direct" && recipient.kind === "position" && recipient.directing === "directs_one_way";
}

/**
 * When a rate is reached, the time by which enough of what it counts has left
 * the window for this send to fit, oldest first: for a pair an exempt
 * directive took past the bound, or a send to several, more than the oldest
 * must leave. A count leaves the window at its time plus the window, so it is
 * counted while that is later than now.
 */
function rateReached(rate: {
  readonly counted: readonly Counted[];
  readonly window: Duration;
  readonly adding: number;
  readonly bound: number;
  readonly at: Instant;
}): Instant | undefined {
  if (rate.adding > rate.bound) {
    throw new RangeError(`A send of ${rate.adding} is more than the bound of ${rate.bound} allows`);
  }
  const inWindow = rate.counted
    .map((counted) => ({ leaves: addDuration(counted.at, rate.window), count: counted.count }))
    .filter((counted) => counted.leaves > rate.at)
    .sort((a, b) => a.leaves - b.leaves);
  const total = inWindow.reduce((sum, counted) => sum + counted.count, 0);
  const excess = total + rate.adding - rate.bound;
  if (excess <= 0) return undefined;
  let left = 0;
  for (const counted of inWindow) {
    left += counted.count;
    if (left >= excess) return counted.leaves;
  }
  throw new Error("A rate reached that no count in its window frees");
}

function addresseeOf(recipient: RecipientCounts): LimitedAddressee {
  switch (recipient.kind) {
    case "position":
      return { kind: "position", position: recipient.position };
    case "person_role":
      return { kind: "person_role", role: recipient.role };
    default:
      return unreachable(recipient);
  }
}

function fixed<T>(made: Result<T, { readonly code: string }>): T {
  if (!made.ok) throw new Error(`Invalid constant: ${made.error.code}`);
  return made.value;
}
