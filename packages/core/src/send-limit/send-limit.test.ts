import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { made } from "../../test-support/topology/topology-world.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type Instant, instant } from "../time/time.ts";
import {
  type Counted,
  type Directing,
  judgeSend,
  LIMIT_DAY,
  LIMIT_HOUR,
  type RecipientCounts,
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
  it("are the design's: 50 not taken, 60 an hour and 300 a day for a pair, 300 deliveries an hour and 1,000 a day for a sender", () => {
    expect(SEND_LIMITS).toEqual({
      mailNotTaken: 50,
      pairPerHour: 60,
      pairPerDay: 300,
      senderPerHour: 300,
      senderPerDay: 1_000,
    });
    expect([HOUR, DAY]).toEqual([3_600_000, 86_400_000]);
  });

  it("let a send through when nothing is counted", () => {
    expect(judged({ recipients: [toPosition(worker, {})] })).toEqual({ ok: true, value: undefined });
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
    const refused = judged({ recipients: [toPosition(worker, { notTaken: 50, sent: sends(60, 30 * MINUTE) })] });
    expect(refused.ok || refused.error.limit).toBe("mail_not_taken");
  });
});

describe("sends per pair per hour", () => {
  it("lets the 60th through and refuses the 61st, until the oldest leaves the hour", () => {
    expect(judged({ recipients: [toPosition(worker, { sent: sends(59, 30 * MINUTE) })] }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, { sent: sends(60, 30 * MINUTE) })] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_hour",
        bound: 60,
        recipient: { kind: "position", position: worker },
        nextAt: NOW - 30 * MINUTE + HOUR,
      },
    });
  });

  it("counts a send made an hour less a millisecond ago, and not one made an hour ago", () => {
    expect(judged({ recipients: [toPosition(worker, { sent: sends(60, HOUR - 1) })] }).ok).toBe(false);
    expect(judged({ recipients: [toPosition(worker, { sent: sends(60, HOUR) })] }).ok).toBe(true);
  });

  it("counts one way: what the recipient sent back is not counted", () => {
    expect(
      judged({ recipients: [toPosition(worker, { sent: sends(30, 10 * MINUTE), received: sends(60, 10 * MINUTE) })] })
        .ok,
    ).toBe(true);
  });

  it("holds for a directive the day's bound never refuses", () => {
    const refused = judged({
      kind: "direct",
      recipients: [toPosition(worker, { sent: sends(60, 10 * MINUTE), directing: "directs_one_way" })],
    });
    expect(refused.ok || refused.error.limit).toBe("pair_per_hour");
  });
});

describe("sends per pair per day", () => {
  // Counted in stretches older than an hour, so the hour's bound is not reached.
  const stretch = (count: number, age: number): Counted[] => [{ at: t(NOW - age), count }];

  it("counts both ways: lets the 300th through and refuses the 301st, until the oldest leaves the day", () => {
    expect(
      judged({ recipients: [toPosition(worker, { sent: stretch(150, 2 * HOUR), received: stretch(149, 3 * HOUR) })] })
        .ok,
    ).toBe(true);
    expect(
      judged({ recipients: [toPosition(worker, { sent: stretch(150, 2 * HOUR), received: stretch(150, 3 * HOUR) })] }),
    ).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 300,
        recipient: { kind: "position", position: worker },
        nextAt: NOW - 3 * HOUR + DAY,
      },
    });
  });

  it("counts a send made a day less a millisecond ago, and not one made a day ago", () => {
    expect(judged({ recipients: [toPosition(worker, { sent: stretch(300, DAY - 1) })] }).ok).toBe(false);
    expect(judged({ recipients: [toPosition(worker, { sent: stretch(300, DAY) })] }).ok).toBe(true);
  });

  it("never refuses a directive to a position the sender directs one way", () => {
    const full = toPosition(worker, { sent: stretch(300, 2 * HOUR), directing: "directs_one_way" });
    expect(judged({ kind: "direct", recipients: [full] }).ok).toBe(true);
  });

  it("refuses an inform there, and says a directive would pass", () => {
    const full = toPosition(worker, { sent: stretch(300, 2 * HOUR), directing: "directs_one_way" });
    expect(judged({ recipients: [full] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 300,
        recipient: { kind: "position", position: worker },
        nextAt: NOW - 2 * HOUR + DAY,
        directivePasses: true,
      },
    });
  });

  it("refuses a directive between positions that do not direct one way, and says nothing of a directive", () => {
    const full = toPosition(worker, { sent: stretch(300, 2 * HOUR) });
    const refused = judged({ kind: "direct", recipients: [full] });
    expect(refused.ok || refused.error.limit).toBe("pair_per_day");
    expect(refused.ok || Object.hasOwn(refused.error, "directivePasses")).toBe(false);
    const inform = judged({ recipients: [full] });
    expect(inform.ok || Object.hasOwn(inform.error, "directivePasses")).toBe(false);
  });

  it("says nothing of a directive when a directive would be refused too", () => {
    const full = toPosition(worker, {
      sent: [...stretch(240, 2 * HOUR), ...sends(60, 10 * MINUTE)],
      directing: "directs_one_way",
    });
    const refused = judged({ recipients: [full] });
    expect(refused.ok || refused.error.limit).toBe("pair_per_day");
    expect(refused.ok || Object.hasOwn(refused.error, "directivePasses")).toBe(false);
  });

  it("gives, for a pair exempt directives took to 310, the time by which eleven have left", () => {
    const pair = toPosition(worker, {
      received: sends(310, 20 * HOUR).map((sent, index) => ({ at: t(sent.at + index * 1_000), count: 1 })),
    });
    const refused = judged({ recipients: [pair] });
    expect(refused.ok || refused.error).toMatchObject({
      limit: "pair_per_day",
      nextAt: NOW - 20 * HOUR + 10 * 1_001 + DAY,
    });
  });
});

describe("a send to the owners", () => {
  it("is not refused for what the session sent to positions, even past both of the sender's bounds, and does not count towards the deliveries", () => {
    // Past the bounds, as a later release that lowered them would find a sender.
    const deliveries = [...sends(310, 30 * MINUTE), { at: t(NOW - 2 * HOUR), count: 800 }];
    expect(judged({ recipients: [toOwners([])], deliveries }).ok).toBe(true);
    expect(judged({ recipients: [toPosition(worker, {})], deliveries }).ok).toBe(false);
  });

  it("keeps its own pair's 60 an hour and 300 a day, counting the session's sends alone", () => {
    expect(judged({ recipients: [toOwners(sends(59, 30 * MINUTE))] }).ok).toBe(true);
    expect(judged({ recipients: [toOwners(sends(60, 30 * MINUTE))] })).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_hour",
        bound: 60,
        recipient: { kind: "person_role", role: "owner" },
        nextAt: NOW - 30 * MINUTE + HOUR,
      },
    });
    expect(judged({ recipients: [toOwners([{ at: t(NOW - 2 * HOUR), count: 299 }])] }).ok).toBe(true);
    const day = judged({ recipients: [toOwners([{ at: t(NOW - 2 * HOUR), count: 300 }])] });
    expect(day.ok || day.error).toEqual({
      code: "send_limit_reached",
      limit: "pair_per_day",
      bound: 300,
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

  it("lets the 1,000th of a day through and refuses the 1,001st, a directive the pair's day never refuses included", () => {
    const day = (count: number): Counted[] => [{ at: t(NOW - 5 * HOUR), count }];
    const exempt = toPosition(worker, { directing: "directs_one_way" });
    expect(judged({ kind: "direct", recipients: [exempt], deliveries: day(999) }).ok).toBe(true);
    expect(judged({ kind: "direct", recipients: [exempt], deliveries: day(1_000) })).toEqual({
      ok: false,
      error: { code: "send_limit_reached", limit: "sender_per_day", bound: 1_000, nextAt: NOW - 5 * HOUR + DAY },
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
    expect(judged({ recipients: two, deliveries: day(998) }).ok).toBe(true);
    expect(judged({ recipients: two, deliveries: day(999) })).toEqual({
      ok: false,
      error: { code: "send_limit_reached", limit: "sender_per_day", bound: 1_000, nextAt: NOW - 5 * HOUR + DAY },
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
      recipients: [toPosition(worker, { sent: sends(60, 50 * MINUTE) })],
      deliveries: sends(300, 10 * MINUTE),
    });
    expect(refused.ok || refused.error).toMatchObject({ limit: "sender_per_hour", nextAt: NOW - 10 * MINUTE + HOUR });
    const other = judged({
      recipients: [toPosition(worker, { sent: sends(60, 10 * MINUTE) })],
      deliveries: sends(300, 50 * MINUTE),
    });
    expect(other.ok || other.error).toMatchObject({ limit: "pair_per_hour", nextAt: NOW - 10 * MINUTE + HOUR });
  });

  it("is told the first in the design's order between equal times", () => {
    const refused = judged({
      recipients: [toPosition(worker, { sent: sends(60, 10 * MINUTE) })],
      deliveries: sends(300, 10 * MINUTE),
    });
    expect(refused.ok || refused.error.limit).toBe("pair_per_hour");
  });

  it("is refused whole when it reaches a bound for any one of its recipients", () => {
    const refused = judged({
      recipients: [toPosition(worker, {}), toPosition(other, { sent: sends(60, 10 * MINUTE) })],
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
  it("of two sessions answering each other two minutes apart ends at the pair's day, with its 301st message after ten hours", () => {
    expect(
      playRing([lead, worker], { every: 2 * MINUTE, until: 2 * DAY, kind: "inform", directing: "not_one_way" }),
    ).toEqual({
      message: 301,
      at: 10 * HOUR,
      refusal: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 300,
        recipient: { kind: "position", position: worker },
        nextAt: DAY,
      },
    });
  });

  it("of a ring of three with a hop a minute ends at its 901st message, the first sender's 301st, after fifteen hours", () => {
    expect(
      playRing([lead, worker, other], { every: MINUTE, until: 2 * DAY, kind: "inform", directing: "not_one_way" }),
    ).toMatchObject({
      message: 901,
      at: 15 * HOUR,
      refusal: { limit: "pair_per_day", recipient: { kind: "position", position: worker } },
    });
  });

  it("of a ring of three with a hop every two minutes passes every bound: a person sees it, and no bound ends it", () => {
    expect(
      playRing([lead, worker, other], { every: 2 * MINUTE, until: 3 * DAY, kind: "inform", directing: "not_one_way" }),
    ).toEqual({
      message: "none refused",
    });
  });

  it("of a ring of directives, which the pair's day never refuses, with a hop every 28 seconds ends at the sender's day", () => {
    expect(
      playRing([lead, worker, other], { every: 28_000, until: 2 * DAY, kind: "direct", directing: "directs_one_way" }),
    ).toMatchObject({
      message: 3_001,
      refusal: { limit: "sender_per_day", bound: 1_000 },
    });
  });

  it("of a ring of directives with a hop every 29 seconds passes every bound, at 993 a day from each", () => {
    expect(
      playRing([lead, worker, other], { every: 29_000, until: 2 * DAY, kind: "direct", directing: "directs_one_way" }),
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
          if (reaches.includes("mail_not_taken")) expect(result.error.limit).toBe("mail_not_taken");
          const directivePasses =
            step.message === "inform" &&
            modelReaches({ kept, send: { ...send, message: "direct" }, limits, directing }).length === 0;
          expect(result.error.limit === "pair_per_day" && result.error.directivePasses === true).toBe(directivePasses);
          if (result.error.limit === "mail_not_taken") continue;
          const { nextAt } = result.error;
          const before = judgedAt(nextAt - 1, step.message);
          expect(before.ok).toBe(false);
          // Mail not taken was told above, so a rate alone holds the send, and nothing it counts holds it at its time.
          expect(judgedAt(nextAt, step.message).ok).toBe(true);
          expect(modelReaches({ kept, send: { ...send, at: nextAt }, limits, directing })).toEqual([]);
        }
      }),
      { numRuns: 300 },
    );
  });
});
