import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { made } from "../../test-support/topology/topology-world.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type Instant, instant } from "../time/time.ts";
import { LIMIT_NAMES, type LimitName, type NormalisedTopology } from "../topology-document/topology-document.ts";
import { parseTeamPath, type TeamPath } from "../topology-document/topology-names.ts";
import {
  type Counted,
  type Directing,
  judgeSend,
  LIMIT_DAY,
  LIMIT_HOUR,
  LIMIT_MINUTE,
  type LimitPlace,
  type LimitsDocument,
  limitRaiseRefusal,
  limitStanding,
  limitsFor,
  type RecipientCounts,
  raisedLimit,
  SEND_LIMITS,
  type SendLimits,
  type SendToJudge,
} from "./send-limit.ts";

// Given what a session has sent and been sent, when one more send is judged,
// then it passes, or it is refused at the bound it reaches with the time it
// could next pass.

const MINUTE = 60_000;
const HOUR = LIMIT_HOUR;
const DAY = LIMIT_DAY;
const NOW = 100 * DAY;

const t = (milliseconds: number): Instant => made(instant(milliseconds));
const lead = made(positionId("lead"));
const worker = made(positionId("worker"));
const other = made(positionId("other"));

/** `count` sends, one a millisecond apart, the oldest `age` before now. */
const sends = (count: number, age: number): Counted[] =>
  Array.from({ length: count }, (_, index) => ({ at: t(NOW - age + index), count: 1 }));

const toPosition = (
  position: PositionId,
  counts: {
    readonly notTaken?: number;
    readonly sent?: Counted[];
    readonly received?: Counted[];
    readonly directing?: Directing;
  },
): RecipientCounts => ({
  kind: "position",
  position,
  directing: counts.directing ?? "not_one_way",
  notTaken: counts.notTaken ?? 0,
  sent: counts.sent ?? [],
  received: counts.received ?? [],
});

const toOwners = (sent: Counted[]): RecipientCounts => ({ kind: "person_role", role: "owner", sent });

const judged = (send: {
  readonly kind?: MessageKind;
  readonly recipients: readonly RecipientCounts[];
  readonly deliveries?: Counted[];
  readonly at?: number;
  readonly limits?: SendLimits;
}) =>
  judgeSend({
    kind: send.kind ?? "inform",
    recipients: send.recipients,
    deliveries: send.deliveries ?? [],
    at: t(send.at ?? NOW),
    limits: send.limits ?? SEND_LIMITS,
  });

describe("the bounds", () => {
  it("are the design's: 30 deliveries a minute, 300 an hour and 4,000 a day for a sender, 50 not taken, 120 an hour and 2,500 a day for a pair", () => {
    expect(SEND_LIMITS).toEqual({
      senderPerMinute: 30,
      mailNotTaken: 50,
      pairPerHour: 120,
      pairPerDay: 2_500,
      senderPerHour: 300,
      senderPerDay: 4_000,
    });
    expect([LIMIT_MINUTE, HOUR, DAY]).toEqual([60_000, 3_600_000, 86_400_000]);
  });

  it("let a send through when nothing is counted", () => {
    expect(judged({ recipients: [toPosition(worker, {})] })).toEqual({ ok: true, value: undefined });
  });
});

describe("deliveries per sender per minute", () => {
  // NOW is the first instant of a clock minute; the minute's sends are counted
  // as the index keeps them, at the minute's last instant, or one at a time.
  const inMinute = (count: number): Counted[] => [{ at: t(NOW + MINUTE - 1), count }];
  const halfway = NOW + MINUTE / 2;

  it("lets the 30th of a clock minute through and refuses the 31st, until the next minute's first instant", () => {
    expect(judged({ recipients: [toPosition(worker, {})], deliveries: inMinute(29), at: halfway }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, {})], deliveries: inMinute(30), at: halfway })).toEqual({
      ok: false,
      error: { code: "send_limit_reached", limit: "sender_per_minute", bound: 30, nextAt: NOW + MINUTE },
    });
  });

  it("counts the minute's sends one at a time as it counts the index's row", () => {
    const each = (count: number): Counted[] =>
      Array.from({ length: count }, (_, index) => ({ at: t(NOW + index * 1_000), count: 1 }));
    expect(judged({ recipients: [toPosition(worker, {})], deliveries: each(29), at: halfway }).ok).toBe(true);
    const refused = judged({ recipients: [toPosition(worker, {})], deliveries: each(30), at: halfway });
    expect(refused.ok || refused.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_minute",
      bound: 30,
      nextAt: NOW + MINUTE,
    });
  });

  it("refuses at the last millisecond of the minute and lets the next minute's first instant through", () => {
    const full: Counted[] = [{ at: t(NOW - 1), count: 30 }];
    const last = judged({ recipients: [toPosition(worker, {})], deliveries: full, at: NOW - 1 });
    expect(last.ok || last.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_minute",
      bound: 30,
      nextAt: NOW,
    });
    expect(judged({ recipients: [toPosition(worker, {})], deliveries: full, at: NOW }).ok).toBe(true);
  });

  it("refuses a directive to a position the sender directs one way: nothing is exempt", () => {
    const exempt = toPosition(worker, { directing: "directs_one_way" });
    const refused = judged({ kind: "direct", recipients: [exempt], deliveries: inMinute(30), at: halfway });
    expect(refused.ok || refused.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_minute",
      bound: 30,
      nextAt: NOW + MINUTE,
    });
  });

  it("neither counts nor refuses a send to the owners", () => {
    expect(judged({ recipients: [toOwners([])], deliveries: inMinute(30), at: halfway }).ok).toBe(true);
    expect(judged({ recipients: [toOwners(inMinute(30))], at: halfway }).ok).toBe(true);
  });

  it("counts a send to several once for each", () => {
    const two = [toPosition(worker, {}), toPosition(other, {})];
    expect(judged({ recipients: two, deliveries: inMinute(28), at: halfway }).ok).toBe(true);
    const refused = judged({ recipients: two, deliveries: inMinute(29), at: halfway });
    expect(refused.ok || refused.error.limit).toBe("sender_per_minute");
  });

  it("is named before mail not taken and every rate, with the latest of the sender's own rates' times", () => {
    const refused = judged({
      recipients: [toPosition(worker, { notTaken: 50, sent: sends(120, 10 * MINUTE) })],
      deliveries: [{ at: t(NOW - 50 * MINUTE), count: 270 }, ...inMinute(30)],
      at: halfway,
    });
    // The pair's hour frees at NOW - 10 minutes + an hour, later than the sender's hour at NOW - 50 minutes + an hour.
    expect(refused.ok || refused.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_minute",
      bound: 30,
      nextAt: NOW - 50 * MINUTE + HOUR,
    });
  });

  it("gives no pair's time, so one recipient's day keeps the sender from no other position", () => {
    const pairFull = toPosition(worker, { sent: sends(SEND_LIMITS.pairPerDay, 30 * MINUTE) });
    const refused = judged({ recipients: [pairFull], deliveries: inMinute(30), at: halfway });
    expect(refused.ok || refused.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_minute",
      bound: 30,
      nextAt: NOW + MINUTE,
    });
    expect(judged({ recipients: [toPosition(other, {})], deliveries: inMinute(30), at: NOW + MINUTE }).ok).toBe(true);
  });

  it("is not judged with a send that by itself is more than the minute allows", () => {
    const limits = { ...SEND_LIMITS, senderPerMinute: 1 };
    expect(judged({ recipients: [toPosition(worker, {})], limits }).ok).toBe(true);
    expect(() => judged({ recipients: [toPosition(worker, {}), toPosition(other, {})], limits })).toThrow(RangeError);
  });
});

describe("mail not taken", () => {
  it("lets the 50th through and refuses the 51st, with no time, since only the recipient frees it", () => {
    expect(judged({ recipients: [toPosition(worker, { notTaken: 49 })] }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, { notTaken: 50 })] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "mail_not_taken",
        bound: 50,
        recipient: { kind: "position", position: worker },
      },
    });
  });

  it("holds for a directive the day's bound never refuses", () => {
    const refused = judged({
      kind: "direct",
      recipients: [toPosition(worker, { notTaken: 50, directing: "directs_one_way" })],
    });
    expect(refused.ok || refused.error.limit).toBe("mail_not_taken");
  });

  it("is told before a rate reached at the same send, whatever the rate's time", () => {
    const refused = judged({ recipients: [toPosition(worker, { notTaken: 50, sent: sends(120, 30 * MINUTE) })] });
    expect(refused.ok || refused.error.limit).toBe("mail_not_taken");
  });
});

describe("sends per pair per hour", () => {
  it("lets the 120th through and refuses the 121st, until the oldest leaves the hour", () => {
    expect(judged({ recipients: [toPosition(worker, { sent: sends(119, 30 * MINUTE) })] }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, { sent: sends(120, 30 * MINUTE) })] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_hour",
        bound: 120,
        recipient: { kind: "position", position: worker },
        nextAt: NOW - 30 * MINUTE + HOUR,
      },
    });
  });

  it("counts a send made an hour less a millisecond ago, and not one made an hour ago", () => {
    expect(judged({ recipients: [toPosition(worker, { sent: sends(120, HOUR - 1) })] }).ok).toBe(false);
    expect(judged({ recipients: [toPosition(worker, { sent: sends(120, HOUR) })] }).ok).toBe(true);
  });

  it("counts one way: what the recipient sent back is not counted", () => {
    expect(
      judged({ recipients: [toPosition(worker, { sent: sends(60, 10 * MINUTE), received: sends(120, 10 * MINUTE) })] })
        .ok,
    ).toBe(true);
  });

  it("holds for a directive the day's bound never refuses", () => {
    const refused = judged({
      kind: "direct",
      recipients: [toPosition(worker, { sent: sends(120, 10 * MINUTE), directing: "directs_one_way" })],
    });
    expect(refused.ok || refused.error.limit).toBe("pair_per_hour");
  });
});

describe("sends per pair per day", () => {
  // Counted in stretches older than an hour, so the hour's bound is not reached.
  const stretch = (count: number, age: number): Counted[] => [{ at: t(NOW - age), count }];

  it("counts both ways: lets the 2,500th through and refuses the 2,501st, until the oldest leaves the day", () => {
    expect(
      judged({
        recipients: [toPosition(worker, { sent: stretch(1_250, 2 * HOUR), received: stretch(1_249, 3 * HOUR) })],
      }).ok,
    ).toBe(true);
    expect(
      judged({
        recipients: [toPosition(worker, { sent: stretch(1_250, 2 * HOUR), received: stretch(1_250, 3 * HOUR) })],
      }),
    ).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 2_500,
        recipient: { kind: "position", position: worker },
        nextAt: NOW - 3 * HOUR + DAY,
      },
    });
  });

  it("counts a send made a day less a millisecond ago, and not one made a day ago", () => {
    expect(judged({ recipients: [toPosition(worker, { sent: stretch(2_500, DAY - 1) })] }).ok).toBe(false);
    expect(judged({ recipients: [toPosition(worker, { sent: stretch(2_500, DAY) })] }).ok).toBe(true);
  });

  it("never refuses a directive to a position the sender directs one way", () => {
    const full = toPosition(worker, { sent: stretch(2_500, 2 * HOUR), directing: "directs_one_way" });
    expect(judged({ kind: "direct", recipients: [full] }).ok).toBe(true);
  });

  it("refuses an inform there, and says a directive would pass", () => {
    const full = toPosition(worker, { sent: stretch(2_500, 2 * HOUR), directing: "directs_one_way" });
    expect(judged({ recipients: [full] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 2_500,
        recipient: { kind: "position", position: worker },
        nextAt: NOW - 2 * HOUR + DAY,
        directivePasses: true,
      },
    });
  });

  it("refuses a directive between positions that do not direct one way, and says nothing of a directive", () => {
    const full = toPosition(worker, { sent: stretch(2_500, 2 * HOUR) });
    const refused = judged({ kind: "direct", recipients: [full] });
    expect(refused.ok || refused.error.limit).toBe("pair_per_day");
    expect(refused.ok || Object.hasOwn(refused.error, "directivePasses")).toBe(false);
    const inform = judged({ recipients: [full] });
    expect(inform.ok || Object.hasOwn(inform.error, "directivePasses")).toBe(false);
  });

  it("says nothing of a directive when a directive would be refused too", () => {
    const full = toPosition(worker, {
      sent: [...stretch(2_380, 2 * HOUR), ...sends(120, 10 * MINUTE)],
      directing: "directs_one_way",
    });
    const refused = judged({ recipients: [full] });
    expect(refused.ok || refused.error.limit).toBe("pair_per_day");
    expect(refused.ok || Object.hasOwn(refused.error, "directivePasses")).toBe(false);
  });

  it("gives, for a pair exempt directives took to 2,510, the time by which eleven have left", () => {
    const pair = toPosition(worker, {
      received: sends(2_510, 20 * HOUR).map((sent, index) => ({ at: t(sent.at + index * 1_000), count: 1 })),
    });
    const refused = judged({ recipients: [pair] });
    expect(refused.ok || refused.error).toMatchObject({
      limit: "pair_per_day",
      nextAt: NOW - 20 * HOUR + 10 * 1_001 + DAY,
    });
  });
});

describe("a send to the owners", () => {
  it("is not refused for what the session sent to positions, even past every one of the sender's bounds, and does not count towards the deliveries", () => {
    // Past the bounds, as a later release that lowered them would find a sender.
    const deliveries = [...sends(31, MINUTE / 2), ...sends(310, 30 * MINUTE), { at: t(NOW - 2 * HOUR), count: 3_800 }];
    expect(judged({ recipients: [toOwners([])], deliveries }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, {})], deliveries }).ok).toBe(false);
  });

  it("is not refused under a sender_per_hour a topology sets, which refuses the same sender's next send to a position", () => {
    const limits = { ...SEND_LIMITS, senderPerHour: 2 };
    const deliveries = sends(2, 30 * MINUTE);
    expect(judged({ recipients: [toOwners([])], deliveries, limits }).ok).toBe(true);
    const refused = judged({ recipients: [toPosition(worker, {})], deliveries, limits });
    expect(refused.ok || refused.error).toMatchObject({ limit: "sender_per_hour", bound: 2 });
  });

  it("is not refused under a sender_per_day a topology sets, which refuses the same sender's next send to a position", () => {
    const limits = { ...SEND_LIMITS, senderPerDay: 2 };
    const deliveries = [{ at: t(NOW - 5 * HOUR), count: 2 }];
    expect(judged({ recipients: [toOwners([])], deliveries, limits }).ok).toBe(true);
    const refused = judged({ recipients: [toPosition(worker, {})], deliveries, limits });
    expect(refused.ok || refused.error).toMatchObject({ limit: "sender_per_day", bound: 2 });
  });

  it("keeps its own pair's 120 an hour and 2,500 a day, counting the session's sends alone", () => {
    expect(judged({ recipients: [toOwners(sends(119, 30 * MINUTE))] }).ok).toBe(true);
    expect(judged({ recipients: [toOwners(sends(120, 30 * MINUTE))] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_hour",
        bound: 120,
        recipient: { kind: "person_role", role: "owner" },
        nextAt: NOW - 30 * MINUTE + HOUR,
      },
    });
    expect(judged({ recipients: [toOwners([{ at: t(NOW - 2 * HOUR), count: 2_499 }])] }).ok).toBe(true);
    const day = judged({ recipients: [toOwners([{ at: t(NOW - 2 * HOUR), count: 2_500 }])] });
    expect(day.ok || day.error).toEqual({
      code: "send_limit_reached",
      limit: "pair_per_day",
      bound: 2_500,
      recipient: { kind: "person_role", role: "owner" },
      nextAt: NOW - 2 * HOUR + DAY,
    });
  });
});

describe("deliveries per sender", () => {
  it("lets the 300th of an hour through and refuses the 301st, until the oldest leaves the hour", () => {
    expect(judged({ recipients: [toPosition(worker, {})], deliveries: sends(299, 30 * MINUTE) }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, {})], deliveries: sends(300, 30 * MINUTE) })).toEqual({
      ok: false,
      error: { code: "send_limit_reached", limit: "sender_per_hour", bound: 300, nextAt: NOW - 30 * MINUTE + HOUR },
    });
  });

  it("lets the 4,000th of a day through and refuses the 4,001st, a directive the pair's day never refuses included", () => {
    const day = (count: number): Counted[] => [{ at: t(NOW - 5 * HOUR), count }];
    const exempt = toPosition(worker, { directing: "directs_one_way" });
    expect(judged({ kind: "direct", recipients: [exempt], deliveries: day(3_999) }).ok).toBe(true);
    expect(judged({ kind: "direct", recipients: [exempt], deliveries: day(4_000) })).toEqual({
      ok: false,
      error: { code: "send_limit_reached", limit: "sender_per_day", bound: 4_000, nextAt: NOW - 5 * HOUR + DAY },
    });
  });

  it("counts a send to several once for each, so it waits for as many to leave", () => {
    const two = [toPosition(worker, {}), toPosition(other, {})];
    expect(judged({ recipients: two, deliveries: sends(298, 30 * MINUTE) }).ok).toBe(true);
    const refused = judged({ recipients: two, deliveries: sends(300, 30 * MINUTE) });
    expect(refused.ok || refused.error).toMatchObject({
      limit: "sender_per_hour",
      nextAt: NOW - 30 * MINUTE + 1 + HOUR,
    });
  });

  it("counts a send to several once for each against the sender's day too", () => {
    const two = [toPosition(worker, {}), toPosition(other, {})];
    const day = (count: number): Counted[] => [{ at: t(NOW - 5 * HOUR), count }];
    expect(judged({ recipients: two, deliveries: day(3_998) }).ok).toBe(true);
    expect(judged({ recipients: two, deliveries: day(3_999) })).toEqual({
      ok: false,
      error: { code: "send_limit_reached", limit: "sender_per_day", bound: 4_000, nextAt: NOW - 5 * HOUR + DAY },
    });
  });

  it("is not judged with a send that by itself is more than a bound allows", () => {
    const limits = { ...SEND_LIMITS, senderPerHour: 1 };
    expect(() => judged({ recipients: [toPosition(worker, {}), toPosition(other, {})], limits })).toThrow(RangeError);
  });

  it("is not judged with no recipient", () => {
    expect(() => judged({ recipients: [] })).toThrow(RangeError);
  });

  it("is not judged with one recipient named twice, which would pass that pair's bounds while the sender's counted both", () => {
    const nearly = toPosition(worker, { notTaken: 49 });
    expect(judged({ recipients: [nearly, toPosition(other, { notTaken: 49 })] }).ok).toBe(true);
    expect(() => judged({ recipients: [nearly, nearly] })).toThrow(RangeError);
    expect(() => judged({ recipients: [nearly, toPosition(worker, {})] })).toThrow(RangeError);
    expect(judged({ recipients: [toPosition(worker, {}), toOwners([])] }).ok).toBe(true);
    expect(() => judged({ recipients: [toOwners([]), toOwners([])] })).toThrow(RangeError);
  });

  it("is judged with a count of one send, and not with a count of none, a part of one, or fewer than none not taken", () => {
    const count = (each: number): Counted[] => [{ at: t(NOW - MINUTE), count: each }];
    expect(judged({ recipients: [toPosition(worker, { sent: count(1) })] }).ok).toBe(true);
    expect(judged({ recipients: [toOwners(count(1))], deliveries: count(1) }).ok).toBe(true);
    expect(() => judged({ recipients: [toPosition(worker, { sent: count(0) })] })).toThrow(RangeError);
    expect(() => judged({ recipients: [toPosition(worker, { received: count(-5) })] })).toThrow(RangeError);
    expect(() => judged({ recipients: [toOwners(count(1.5))] })).toThrow(RangeError);
    expect(() => judged({ recipients: [toPosition(worker, {})], deliveries: count(0) })).toThrow(RangeError);
    expect(judged({ recipients: [toPosition(worker, { notTaken: 0 })] }).ok).toBe(true);
    expect(() => judged({ recipients: [toPosition(worker, { notTaken: -1 })] })).toThrow(RangeError);
    expect(() => judged({ recipients: [toPosition(worker, { notTaken: 1.5 })] })).toThrow(RangeError);
  });
});

describe("a send that reaches several rates", () => {
  it("is told the latest of their times, the earliest at which every one of them lets it through", () => {
    const refused = judged({
      recipients: [toPosition(worker, { sent: sends(120, 50 * MINUTE) })],
      deliveries: sends(300, 10 * MINUTE),
    });
    expect(refused.ok || refused.error).toMatchObject({ limit: "sender_per_hour", nextAt: NOW - 10 * MINUTE + HOUR });
    const other = judged({
      recipients: [toPosition(worker, { sent: sends(120, 10 * MINUTE) })],
      deliveries: sends(300, 50 * MINUTE),
    });
    expect(other.ok || other.error).toMatchObject({ limit: "pair_per_hour", nextAt: NOW - 10 * MINUTE + HOUR });
  });

  it("is told the first in the design's order between equal times", () => {
    const refused = judged({
      recipients: [toPosition(worker, { sent: sends(120, 10 * MINUTE) })],
      deliveries: sends(300, 10 * MINUTE),
    });
    expect(refused.ok || refused.error.limit).toBe("pair_per_hour");
  });

  it("is refused whole when it reaches a bound for any one of its recipients", () => {
    const refused = judged({
      recipients: [toPosition(worker, {}), toPosition(other, { sent: sends(120, 10 * MINUTE) })],
    });
    expect(refused.ok || refused.error).toMatchObject({
      limit: "pair_per_hour",
      recipient: { kind: "position", position: other },
    });
  });
});

// Sessions that answer each other on a clock, every recipient acking receipt
// at once, judged with the counts a plain list of every send they made gives.

type Sent = { readonly from: PositionId; readonly to: PositionId; readonly at: number };

function countsFrom(pair: {
  readonly log: readonly Sent[];
  readonly from: PositionId;
  readonly to: PositionId;
  readonly directing: Directing;
}): RecipientCounts {
  const { log, from, to, directing } = pair;
  const counted = (sent: readonly Sent[]) => sent.map((each) => ({ at: t(each.at), count: 1 }));
  return toPosition(to, {
    directing,
    sent: counted(log.filter((each) => each.from === from && each.to === to)),
    received: counted(log.filter((each) => each.from === to && each.to === from)),
  });
}

/** Sends around `ring` one hop every `every` milliseconds until one is refused or `until` is reached. */
function playRing(
  ring: readonly PositionId[],
  options: {
    readonly every: number;
    readonly until: number;
    readonly kind: MessageKind;
    readonly directing: Directing;
  },
) {
  let log: Sent[] = [];
  for (let index = 0; index * options.every < options.until; index += 1) {
    const at = index * options.every;
    const from = ring[index % ring.length];
    const to = ring[(index + 1) % ring.length];
    if (from === undefined || to === undefined) throw new Error("empty ring");
    log = log.filter((each) => each.at + DAY > at);
    const deliveries = log.filter((each) => each.from === from).map((each) => ({ at: t(each.at), count: 1 }));
    const judgedSend: SendToJudge = {
      kind: options.kind,
      recipients: [countsFrom({ log, from, to, directing: options.directing })],
      deliveries,
      at: t(at),
      limits: SEND_LIMITS,
    };
    const result = judgeSend(judgedSend);
    if (!result.ok) return { message: index + 1, at, refusal: result.error };
    log.push({ from, to, at });
  }
  return { message: "none refused" as const };
}

describe("a loop played out", () => {
  it("of two sessions answering each other at once, a hop every 100 ms, ends at the sender's minute, with its 61st message after six seconds", () => {
    expect(playRing([lead, worker], { every: 100, until: DAY, kind: "inform", directing: "not_one_way" })).toEqual({
      message: 61,
      at: 6_000,
      refusal: { code: "send_limit_reached", limit: "sender_per_minute", bound: 30, nextAt: MINUTE },
    });
  });

  it("of two sessions answering each other two seconds apart ends at the pair's hour, with its 241st message after eight minutes", () => {
    expect(playRing([lead, worker], { every: 2_000, until: DAY, kind: "inform", directing: "not_one_way" })).toEqual({
      message: 241,
      at: 8 * MINUTE,
      refusal: {
        code: "send_limit_reached",
        limit: "pair_per_hour",
        bound: 120,
        recipient: { kind: "position", position: worker },
        nextAt: HOUR,
      },
    });
  });

  // It plays 7,501 hops through the judge, which took up to 5.1 seconds on a
  // loaded runner, so it has a timeout of its own.
  it("of a ring of three with a hop every ten seconds ends at the pair's day, at its 7,501st message, the first sender's 2,501st", {
    timeout: 30_000,
  }, () => {
    expect(
      playRing([lead, worker, other], { every: 10_000, until: 2 * DAY, kind: "inform", directing: "not_one_way" }),
    ).toEqual({
      message: 7_501,
      at: 75_000_000,
      refusal: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 2_500,
        recipient: { kind: "position", position: worker },
        nextAt: DAY,
      },
    });
  });

  it("of a ring of three with a hop every two minutes passes every bound: a person sees it, and no bound ends it", () => {
    expect(
      playRing([lead, worker, other], { every: 2 * MINUTE, until: 3 * DAY, kind: "inform", directing: "not_one_way" }),
    ).toEqual({
      message: "none refused",
    });
  });

  it("of a ring of directives, which the pair's day never refuses, with a hop every nine seconds ends at the pair's hour", () => {
    expect(
      playRing([lead, worker, other], { every: 9_000, until: DAY, kind: "direct", directing: "directs_one_way" }),
    ).toMatchObject({
      message: 361,
      refusal: { limit: "pair_per_hour", bound: 120 },
    });
  });

  // One recipient each holds a sender under the pair's 120 an hour, 2,880 a
  // day, which the sender's day of 4,000 never reaches. A hop every eleven
  // seconds, not ten: at ten each sender sends exactly 120 an hour, and the
  // index keeps a minute's sends at its last millisecond, so a server's hour
  // holds a 121st and refuses at the 361st where this list of exact times
  // would pass.
  // It plays 25 hours, past a day: each sender sends about 2,618 in the day,
  // past the pair's 2,500, which does not refuse a one-way directive, and
  // under the sender's 4,000. The thousands of hops take a timeout of their own.
  it("of a ring of directives with a hop every eleven seconds passes every bound for a day, under 120 an hour from each", {
    timeout: 30_000,
  }, () => {
    expect(
      playRing([lead, worker, other], {
        every: 11_000,
        until: 25 * HOUR,
        kind: "direct",
        directing: "directs_one_way",
      }),
    ).toEqual({
      message: "none refused",
    });
  });
});

// The property: a model that keeps every send in a plain list, and counts
// each bound straight from it, agrees with the judge, and the time a refusal
// gives is the first at which the judge lets the send through.

const PARTIES = [lead, worker, other] as const;
type Target = number | "owners";
type Step =
  | {
      readonly kind: "send";
      readonly from: number;
      readonly to: Target;
      readonly message: MessageKind;
      readonly after: number;
    }
  | { readonly kind: "take"; readonly by: number; readonly from: number };

const steps = fc.array(
  fc.oneof(
    {
      arbitrary: fc.record({
        kind: fc.constant("send" as const),
        from: fc.nat(2),
        to: fc.oneof(fc.nat(2), fc.constant("owners" as const)),
        message: fc.constantFrom<MessageKind>("direct", "inform"),
        after: fc.constantFrom(0, 1, MINUTE, 10 * MINUTE, HOUR - 1, HOUR, 6 * HOUR, DAY - 1),
      }),
      weight: 6,
    },
    { arbitrary: fc.record({ kind: fc.constant("take" as const), by: fc.nat(2), from: fc.nat(2) }), weight: 1 },
  ),
  { maxLength: 60 },
);
const smallLimits = fc.record({
  senderPerMinute: fc.integer({ min: 1, max: 4 }),
  mailNotTaken: fc.integer({ min: 1, max: 5 }),
  pairPerHour: fc.integer({ min: 1, max: 6 }),
  pairPerDay: fc.integer({ min: 1, max: 8 }),
  senderPerHour: fc.integer({ min: 1, max: 6 }),
  senderPerDay: fc.integer({ min: 1, max: 10 }),
});
const directing = fc.array(fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }), { minLength: 3, maxLength: 3 });

type Kept = { readonly from: number; readonly to: Target; readonly at: number; readonly taken: boolean };

/** What the model says the send reaches, each bound counted from the list. */
function modelReaches(model: {
  readonly kept: readonly Kept[];
  readonly send: { readonly from: number; readonly to: Target; readonly message: MessageKind; readonly at: number };
  readonly limits: SendLimits;
  readonly directing: Directing;
}) {
  const { kept, send, limits, directing } = model;
  const inLast = (window: number) => kept.filter((each) => each.at > send.at - window);
  const reached: string[] = [];
  if (
    send.to !== "owners" &&
    kept.filter((each) => each.from === send.from && each.to === send.to && !each.taken).length >= limits.mailNotTaken
  ) {
    reached.push("mail_not_taken");
  }
  if (inLast(HOUR).filter((each) => each.from === send.from && each.to === send.to).length >= limits.pairPerHour)
    reached.push("pair_per_hour");
  const pairDay = inLast(DAY).filter(
    (each) =>
      (each.from === send.from && each.to === send.to) ||
      (send.to !== "owners" && each.from === send.to && each.to === send.from),
  ).length;
  if (pairDay >= limits.pairPerDay && !(send.message === "direct" && directing === "directs_one_way"))
    reached.push("pair_per_day");
  if (send.to !== "owners") {
    const toPositions = (window: number) =>
      inLast(window).filter((each) => each.from === send.from && each.to !== "owners").length;
    const thisMinute = kept.filter(
      (each) =>
        each.from === send.from &&
        each.to !== "owners" &&
        Math.floor(each.at / MINUTE) === Math.floor(send.at / MINUTE),
    ).length;
    if (thisMinute >= limits.senderPerMinute) reached.push("sender_per_minute");
    if (toPositions(HOUR) >= limits.senderPerHour) reached.push("sender_per_hour");
    if (toPositions(DAY) >= limits.senderPerDay) reached.push("sender_per_day");
  }
  return reached;
}

/** The counts the judge is given, from the list: sends at one time counted together. */
function snapshot(model: {
  readonly kept: readonly Kept[];
  readonly from: number;
  readonly to: Target;
  readonly directing: Directing;
}): { recipient: RecipientCounts; deliveries: Counted[] } {
  const { kept, from, to, directing } = model;
  const grouped = (sent: readonly Kept[]): Counted[] => {
    const byTime = new Map<number, number>();
    for (const each of sent) byTime.set(each.at, (byTime.get(each.at) ?? 0) + 1);
    return [...byTime].map(([at, count]) => ({ at: t(at), count }));
  };
  const sent = grouped(kept.filter((each) => each.from === from && each.to === to));
  const deliveries = grouped(kept.filter((each) => each.from === from && each.to !== "owners"));
  if (to === "owners") return { recipient: toOwners(sent), deliveries };
  const position = PARTIES[to];
  if (position === undefined) throw new Error("no such party");
  return {
    recipient: toPosition(position, {
      directing,
      notTaken: kept.filter((each) => each.from === from && each.to === to && !each.taken).length,
      sent,
      received: grouped(kept.filter((each) => each.from === to && each.to === from)),
    }),
    deliveries,
  };
}

describe("the judge against a plain list of every send", () => {
  it("refuses exactly when the list reaches a bound, names one it reaches, says when a directive would pass, and gives the first time it lets the send through", () => {
    fc.assert(
      fc.property(steps, smallLimits, directing, (played, limits, directs) => {
        let kept: readonly Kept[] = [];
        let now = NOW;
        for (let step of played) {
          if (step.kind === "take") {
            const { from, by } = step;
            kept = kept.map((each) => (each.from === from && each.to === by ? { ...each, taken: true } : each));
            continue;
          }
          now += step.after;
          // A session never sends to its own position; the next party stands in.
          if (step.to === step.from) step = { ...step, to: (step.from + 1) % PARTIES.length };
          const directing: Directing =
            step.to !== "owners" && directs[step.from]?.[step.to] === true && directs[step.to]?.[step.from] !== true
              ? "directs_one_way"
              : "not_one_way";
          const send = { from: step.from, to: step.to, message: step.message, at: now };
          const reaches = modelReaches({ kept, send, limits, directing });
          const { recipient, deliveries } = snapshot({ kept, from: step.from, to: step.to, directing });
          const judgedAt = (at: number, kind: MessageKind) =>
            judgeSend({ kind, recipients: [recipient], deliveries, at: t(at), limits });
          const result = judgedAt(now, step.message);
          expect(result.ok).toBe(reaches.length === 0);
          if (result.ok) {
            kept = [...kept, { from: step.from, to: step.to, at: now, taken: false }];
            continue;
          }
          expect(reaches).toContain(result.error.limit);
          if (reaches.includes("sender_per_minute")) expect(result.error.limit).toBe("sender_per_minute");
          else if (reaches.includes("mail_not_taken")) expect(result.error.limit).toBe("mail_not_taken");
          const directivePasses =
            step.message === "inform" &&
            modelReaches({ kept, send: { ...send, message: "direct" }, limits, directing }).length === 0;
          expect(result.error.limit === "pair_per_day" && result.error.directivePasses === true).toBe(directivePasses);
          if (result.error.limit === "mail_not_taken") continue;
          const { nextAt } = result.error;
          const before = judgedAt(nextAt - 1, step.message);
          expect(before.ok).toBe(false);
          // The minute's bound gives the sender's own rates' time: a pair's rate, or mail not taken, may still hold the send then.
          if (result.error.limit === "sender_per_minute") {
            const left = modelReaches({ kept, send: { ...send, at: nextAt }, limits, directing });
            expect(left.filter((limit) => limit.startsWith("sender_"))).toEqual([]);
            continue;
          }
          // Mail not taken was told above, so a rate alone holds the send, and nothing it counts holds it at its time.
          expect(judgedAt(nextAt, step.message).ok).toBe(true);
          expect(modelReaches({ kept, send: { ...send, at: nextAt }, limits, directing })).toEqual([]);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("the limits a topology sets", () => {
  const team = (path: string): TeamPath => made(parseTeamPath(path));
  const document = (
    given: Pick<NormalisedTopology, "limits" | "teamLimits">,
  ): Pick<NormalisedTopology, "limits" | "teamLimits"> => given;

  it("are the defaults for a document that sets none", () => {
    expect(limitsFor(document({}), team("a"))).toEqual(SEND_LIMITS);
  });

  it("take the top level's for a team that sets none, and the defaults for what the top level leaves", () => {
    expect(limitsFor(document({ limits: { pair_per_hour: 10 } }), team("a/b"))).toEqual({
      ...SEND_LIMITS,
      pairPerHour: 10,
    });
  });

  it("take the nearest setting of each limit, the team's own before each team above and the top level", () => {
    const limits = limitsFor(
      document({
        limits: { pair_per_hour: 10, pair_per_day: 20, sender_per_hour: 30 },
        teamLimits: [
          { team: team("a"), limits: { pair_per_day: 21, sender_per_day: 41 } },
          { team: team("a/b"), limits: { sender_per_day: 42 } },
        ],
      }),
      team("a/b"),
    );
    expect(limits).toEqual({ ...SEND_LIMITS, pairPerHour: 10, pairPerDay: 21, senderPerHour: 30, senderPerDay: 42 });
  });

  it("take the nearest of two teams above that set a limit, and say which gives it", () => {
    const given = document({
      teamLimits: [
        { team: team("a"), limits: { pair_per_hour: 7 } },
        { team: team("a/b"), limits: { pair_per_hour: 8 } },
      ],
    });
    expect(limitsFor(given, team("a/b/c")).pairPerHour).toBe(8);
    expect(limitStanding(given, { kind: "team", team: team("a/b/c") }, "pair_per_hour")).toEqual({
      kind: "team",
      team: team("a/b"),
      value: 8,
    });
  });

  it("say what gives each limit at a place: its own setting, the top level's or the default", () => {
    const given = document({
      limits: { pair_per_day: 20 },
      teamLimits: [{ team: team("a"), limits: { pair_per_hour: "none" } }],
    });
    const at = (place: LimitPlace, name: LimitName) => limitStanding(given, place, name);
    expect(at({ kind: "team", team: team("a") }, "pair_per_hour")).toEqual({ kind: "set", value: "none" });
    expect(at({ kind: "team", team: team("a") }, "pair_per_day")).toEqual({ kind: "topology", value: 20 });
    expect(at({ kind: "topology" }, "pair_per_day")).toEqual({ kind: "set", value: 20 });
    // The top level is no team, so it never holds a team's setting.
    expect(at({ kind: "topology" }, "pair_per_hour")).toEqual({ kind: "default", value: SEND_LIMITS.pairPerHour });
  });

  it("match a team by whole names, so a team's limits reach neither a team that only begins as it does nor one above it", () => {
    const given = document({ teamLimits: [{ team: team("a/b"), limits: { mail_not_taken: 5 } }] });
    expect(limitsFor(given, team("a/bc")).mailNotTaken).toBe(SEND_LIMITS.mailNotTaken);
    expect(limitsFor(given, team("a")).mailNotTaken).toBe(SEND_LIMITS.mailNotTaken);
    expect(limitsFor(given, team("a/b/c")).mailNotTaken).toBe(5);
  });

  it("read none as no bound, nearer than a number set above it", () => {
    const limits = limitsFor(
      document({
        limits: { mail_not_taken: 5 },
        teamLimits: [{ team: team("a"), limits: { mail_not_taken: "none" } }],
      }),
      team("a"),
    );
    expect(limits.mailNotTaken).toBe(Number.POSITIVE_INFINITY);
  });

  it("set every limit by its own name", () => {
    const limits = limitsFor(
      document({
        limits: { pair_per_hour: 1, pair_per_day: 2, sender_per_hour: 3, sender_per_day: 4, mail_not_taken: 5 },
      }),
      team("a"),
    );
    expect(limits).toEqual({
      senderPerMinute: SEND_LIMITS.senderPerMinute,
      pairPerHour: 1,
      pairPerDay: 2,
      senderPerHour: 3,
      senderPerDay: 4,
      mailNotTaken: 5,
    });
  });

  it("let a send through at a bound of none, however much is counted", () => {
    const limits = { ...SEND_LIMITS, mailNotTaken: Number.POSITIVE_INFINITY };
    const judged = judgeSend({
      kind: "inform",
      recipients: [
        { kind: "position", position: lead, directing: "not_one_way", notTaken: 1_000_000, sent: [], received: [] },
      ],
      deliveries: [],
      at: t(NOW),
      limits,
    });
    expect(judged.ok).toBe(true);
  });
});

// Given a topology's own limits, when a plan or an apply is judged for a
// caller who may, may not or cannot now be told to raise them, then it goes
// on, or it is refused at the first limit set above its default (#470).
describe("a limit raised above its default", () => {
  const DEFAULTS = {
    pair_per_hour: SEND_LIMITS.pairPerHour,
    pair_per_day: SEND_LIMITS.pairPerDay,
    sender_per_hour: SEND_LIMITS.senderPerHour,
    sender_per_day: SEND_LIMITS.senderPerDay,
    mail_not_taken: SEND_LIMITS.mailNotTaken,
  } as const satisfies Record<LimitName, number>;
  const NAMES = LIMIT_NAMES;
  const payments = made(parseTeamPath("payments"));
  const ops = made(parseTeamPath("ops"));
  const atTop = (limit: LimitName, value: number | "none"): LimitsDocument => ({ limits: { [limit]: value } });
  const inTeam = (team: TeamPath, limit: LimitName, value: number | "none"): LimitsDocument => ({
    teamLimits: [{ team, limits: { [limit]: value } }],
  });

  it("takes each default as the design's, so a later change to one moves the bound with it", () => {
    expect(DEFAULTS).toEqual({
      pair_per_hour: 120,
      pair_per_day: 2_500,
      sender_per_hour: 300,
      sender_per_day: 4_000,
      mail_not_taken: 50,
    });
  });

  it("lets each limit through at its default and below, at the top level and in a team, and finds none in a file with no limits", () => {
    expect(raisedLimit({})).toBeUndefined();
    for (const limit of NAMES) {
      for (const value of [DEFAULTS[limit], 1]) {
        expect(raisedLimit(atTop(limit, value))).toBeUndefined();
        expect(raisedLimit(inTeam(payments, limit, value))).toBeUndefined();
      }
    }
  });

  it("finds each limit one past its default, or none, at the top level and in a team, with where, what and the default", () => {
    for (const limit of NAMES) {
      for (const value of [DEFAULTS[limit] + 1, "none"] as const) {
        expect(raisedLimit(atTop(limit, value))).toEqual({
          place: { kind: "topology" },
          limit,
          value,
          default: DEFAULTS[limit],
        });
        expect(raisedLimit(inTeam(payments, limit, value))).toEqual({
          place: { kind: "team", team: payments },
          limit,
          value,
          default: DEFAULTS[limit],
        });
      }
    }
  });

  it("names the top level's first, then each team's in the file's order, within a place in the limits' own order", () => {
    const document: LimitsDocument = {
      limits: { pair_per_hour: 120, mail_not_taken: 51, sender_per_day: "none" },
      teamLimits: [
        { team: ops, limits: { pair_per_hour: 121 } },
        { team: payments, limits: { pair_per_day: "none" } },
      ],
    };
    expect(raisedLimit(document)).toMatchObject({ place: { kind: "topology" }, limit: "sender_per_day" });
    expect(raisedLimit({ ...document, limits: { pair_per_hour: 120 } })).toMatchObject({
      place: { kind: "team", team: ops },
      limit: "pair_per_hour",
    });
    expect(raisedLimit({ teamLimits: [{ team: ops, limits: {} }, ...(document.teamLimits ?? []).slice(1)] })).toEqual({
      place: { kind: "team", team: payments },
      limit: "pair_per_day",
      value: "none",
      default: 2_500,
    });
  });

  it("finds a raise wherever it is among any settings, and only where one is", () => {
    const value = (limit: LimitName) =>
      fc.oneof(fc.integer({ min: 1, max: DEFAULTS[limit] + 2 }), fc.constant("none" as const));
    const limits = fc.record(
      {
        pair_per_hour: value("pair_per_hour"),
        pair_per_day: value("pair_per_day"),
        sender_per_hour: value("sender_per_hour"),
        sender_per_day: value("sender_per_day"),
        mail_not_taken: value("mail_not_taken"),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(limits, fc.array(limits, { maxLength: 3 }), (top, teams) => {
        const document: LimitsDocument = {
          limits: top,
          teamLimits: teams.map((each, index) => ({ team: made(parseTeamPath(`team-${index}`)), limits: each })),
        };
        const raises = [top, ...teams].some((each) =>
          NAMES.some((limit) => {
            const set = each[limit];
            return set !== undefined && (set === "none" || set > DEFAULTS[limit]);
          }),
        );
        expect(raisedLimit(document) !== undefined).toBe(raises);
      }),
    );
  });

  it("refuses a caller who may not raise them the first limit raised, and stores nothing of who they are", () => {
    expect(limitRaiseRefusal(atTop("mail_not_taken", 51), "no")).toEqual({
      code: "limit_not_yours_to_raise",
      place: { kind: "topology" },
      limit: "mail_not_taken",
      value: 51,
      default: 50,
    });
    expect(limitRaiseRefusal(atTop("mail_not_taken", 50), "no")).toBeUndefined();
  });

  it("makes a caller the host cannot judge now wait only where a limit is raised", () => {
    expect(limitRaiseRefusal(inTeam(payments, "pair_per_day", "none"), "unknown")).toEqual({
      code: "limit_raise_unknown",
    });
    expect(limitRaiseRefusal(inTeam(payments, "pair_per_day", 2_500), "unknown")).toBeUndefined();
  });

  it("lets a caller who may, or one the host gives no standing, set what they like", () => {
    expect(limitRaiseRefusal(atTop("sender_per_day", "none"), "yes")).toBeUndefined();
    expect(limitRaiseRefusal(atTop("sender_per_day", "none"), undefined)).toBeUndefined();
  });
});
