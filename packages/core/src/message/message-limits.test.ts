import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import type { DeliveryId } from "../delivery-id/delivery-id.ts";
import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";
import type { MessageKind } from "../message-kind/message-kind.ts";
import type { Addressee } from "../message-party/message-party.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { topologyName } from "../topology-document/topology-names.ts";

type Core = typeof import("../index.ts");

// Given sessions that send to each other, when a send would pass one of the
// limits on sending, then it is refused as `send_limit_reached`, and the
// exchange ends at the message the design says (#381, part 3).

const ADA = { person: "ada-credential" } as const;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Past the epoch's first day, so the day's window at the first sends begins after the epoch. */
const START = 2 * DAY;
/**
 * When the first minute's sends leave the hour: the counts keep a minute at
 * its last millisecond, so a count leaves a window late, never early.
 */
const FIRST_MINUTE_LEAVES_HOUR = START + MINUTE - 1 + HOUR;
const TOPOLOGY = made(topologyName("build"));
/** More sends than any exchange here makes before a refusal, so one that is never refused fails, not hangs. */
const ENOUGH = 4_000;

type Session = { readonly position: string; readonly token: string };

let world: HttpWorld;
/** The last id an exchange made, kept across a test's exchanges, so no two commands share one and a later one is no retry. */
let ids = 0;
/** Each recipient's cursor, kept across a test's exchanges. */
let cursors = new Map<string, number>();
beforeEach(() => {
  world = httpWorld();
  ids = 0;
  cursors = new Map();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

/** Applies `document`'s teams and roles, and reports a session in to each key named, in order. */
async function staffed(document: object, keys: readonly string[]): Promise<readonly Session[]> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", ...document } },
        { ...ADA, now: START },
      ),
    ),
  );
  const sessions: Session[] = [];
  for (const key of keys) {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${key.replace("/", "-")}`, topology: "build", position: found.id },
          { ...ADA, now: START },
        ),
      ),
    );
    const reported = reportedInAnswer.parse(
      resultOf(
        await world.post(
          "report_in",
          { commandId: `report-${key.replace("/", "-")}`, code: issued.code },
          { now: START },
        ),
      ),
    );
    sessions.push({ position: found.id, token: reported.token });
  }
  return sessions;
}

/**
 * Plays an exchange inside one call of the core, as each operation would run
 * over HTTP: each send through `sendMessage`, and each recipient, before the
 * next send, receiving and acking receipt of what it was handed, so mail not
 * taken stays at none unless a test leaves it.
 */
class Exchange {
  readonly #core: Core;
  readonly #host: Host;

  constructor(core: Core, host: Host) {
    this.#core = core;
    this.#host = host;
  }

  #at(milliseconds: number): CallContext {
    return {
      now: made(instant(milliseconds)),
      newId: () => {
        ids += 1;
        return `x-${ids}`;
      },
    };
  }

  #newCommand(): CommandId {
    ids += 1;
    return made(commandId(`c-${ids}`));
  }

  /** A send by `from`'s session, refused or not. */
  send(
    from: Session,
    options: {
      readonly to: Addressee | { readonly kind: "people" };
      readonly kind: MessageKind;
      readonly at: number;
      readonly body?: string;
      readonly reference?: string;
    },
  ): ReturnType<Core["sendMessage"]> {
    return this.#core.sendMessage(this.#host, {
      command: {
        commandId: this.#newCommand(),
        topology: TOPOLOGY,
        sender: { kind: "position", position: made(positionId(from.position)), generation: 1 },
        to: options.to,
        kind: options.kind,
        body: options.body ?? "the next turn",
        ...(options.reference === undefined ? {} : { reference: options.reference }),
      },
      context: this.#at(options.at),
    });
  }

  /**
   * `session` receives what waits for it and, unless told not to, acks receipt
   * of each delivery handed over; it returns the deliveries handed over.
   */
  async take(
    session: Session,
    at: number,
    options: { readonly ack: "all" | "none" } = { ack: "all" },
  ): Promise<readonly DeliveryId[]> {
    const received = await this.#core.receiveMail(this.#host, {
      request: {
        topology: TOPOLOGY,
        caller: callerOf(session),
        after: cursors.get(session.position) ?? 0,
        returns: "passed_over",
      },
      context: this.#at(at),
    });
    if (!received.ok) throw new Error(`The receive was refused: ${received.error.code}`);
    cursors.set(session.position, received.value.next);
    const deliveries = received.value.notices.map((notice) => notice.delivery);
    if (options.ack === "all") await this.ack(session, { deliveries, at });
    return deliveries;
  }

  /** `session` acks receipt of each of `deliveries`, already handed over to it. */
  async ack(
    session: Session,
    options: { readonly deliveries: readonly DeliveryId[]; readonly at: number },
  ): Promise<void> {
    for (const delivery of options.deliveries) {
      const acked = await this.#core.ackReceipt(this.#host, {
        command: { commandId: this.#newCommand(), topology: TOPOLOGY, delivery, caller: callerOf(session) },
        context: this.#at(options.at),
      });
      if (!acked.ok) throw new Error(`The receipt ack was refused: ${acked.error.code}`);
    }
  }
}

function callerOf(session: Session) {
  return { kind: "position", position: made(positionId(session.position)), generation: 1 } as const;
}

function toPosition(session: Session): Addressee {
  return { kind: "position", position: made(positionId(session.position)) };
}

const TO_OWNERS: Addressee = { kind: "person_role", role: "owner" };

/** Runs `play` in one call of the core, with an exchange over its host. */
function playing<T>(play: (exchange: Exchange) => Promise<T>): Promise<T> {
  return world.core((core, host) => play(new Exchange(core, host)));
}

/** When a played stretch of the day starts: twenty hours in, after the minutes {@link staged} counts fill. */
const LATER = START + 20 * HOUR;

/**
 * Stages messages that each row's sender sent its recipient earlier in the
 * day, in the index the judge reads: ten to a minute from {@link START}, each
 * row in minutes of its own, so they fall in the day and out of the hour of
 * {@link LATER}. The open rebuilds the index only when its version changes,
 * so the rows stand; sending as many would take thousands of calls of the core.
 */
async function staged(
  rows: readonly { readonly sender: Session; readonly recipient: Session; readonly messages: number }[],
): Promise<void> {
  await world.core((_core, host) =>
    host.storage.transaction(async (tx) => {
      for (const [index, row] of rows.entries()) {
        for (
          let left = row.messages, minute = START / MINUTE + index;
          left > 0;
          left -= 10, minute += 2 * rows.length
        ) {
          const count = Math.min(left, 10);
          await tx.exec(
            `INSERT INTO send_counts (sender, recipient_kind, recipient, minute, messages, deliveries)
VALUES (?, 'position', ?, ?, ?, ?)`,
            [row.sender.position, row.recipient.position, minute, count, count],
          );
        }
      }
    }),
  );
}

describe("two sessions that answer each other at once, a hop every 100 ms", () => {
  it("end at the 61st message, the first sender's 31st of the minute, until the next minute's first instant", {
    timeout: 60_000,
  }, async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "message", over: "team", to: ["peer"] }] } },
        teams: { pair: { ada: { role: "peer" }, bea: { role: "peer" } } },
      },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");

    const ended = await playing(async (exchange) => {
      for (let turn = 1; turn <= ENOUGH; turn += 1) {
        const at = START + (turn - 1) * 100;
        const [from, to] = turn % 2 === 1 ? [ada, bea] : [bea, ada];
        const sent = await exchange.send(from, { to: toPosition(to), kind: "inform", at });
        if (!sent.ok) return { turn, at, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });
    const answer = await world.post(
      "send",
      {
        commandId: "over-http",
        topology: "build",
        to: { kind: "position", position: bea.position },
        kind: "inform",
        body: "once more",
      },
      { authorization: `Bearer ${ada.token}`, now: ended.at + SECOND },
    );
    const [toOwners, lastMillisecond, nextMinute] = await playing(async (exchange) => [
      await exchange.send(ada, { to: TO_OWNERS, kind: "inform", at: ended.at }),
      await exchange.send(ada, { to: toPosition(bea), kind: "inform", at: START + MINUTE - 1 }),
      await exchange.send(ada, { to: toPosition(bea), kind: "inform", at: START + MINUTE }),
    ]);

    expect(ended.turn).toBe(61);
    expect(ended.at - START).toBe(6 * SECOND);
    expect(ended.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_minute",
      bound: 30,
      nextAt: START + MINUTE,
    });
    expect(answer.status).toBe(429);
    expect(answer.body).toEqual({
      error: { code: "send_limit_reached", limit: "sender_per_minute", bound: 30, nextAt: START + MINUTE },
    });
    expect(toOwners?.ok).toBe(true);
    expect(lastMillisecond).toMatchObject({ ok: false, error: { limit: "sender_per_minute" } });
    expect(nextMinute?.ok).toBe(true);
  });
});

describe("two positions that may only message each other, answering two minutes apart", () => {
  it("end at the inform past the pair's day of 2,500, counted both ways", { timeout: 60_000 }, async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "message", over: "team", to: ["peer"] }] } },
        teams: { pair: { ada: { role: "peer" }, bea: { role: "peer" } } },
      },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");
    // 2,490 between them earlier in the day.
    await staged([
      { sender: ada, recipient: bea, messages: 1_250 },
      { sender: bea, recipient: ada, messages: 1_240 },
    ]);

    const ended = await playing(async (exchange) => {
      for (let turn = 1; turn <= ENOUGH; turn += 1) {
        const at = LATER + (turn - 1) * 2 * MINUTE;
        const [from, to] = turn % 2 === 1 ? [ada, bea] : [bea, ada];
        const sent = await exchange.send(from, { to: toPosition(to), kind: "inform", at });
        if (!sent.ok) return { turn, from, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    // The 2,500th message is the tenth turn, bea's; ada's next inform is refused.
    expect(ended.turn).toBe(11);
    expect(ended.from).toBe(ada);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "pair_per_day", bound: 2_500 });
    // Neither may direct the other, so the refusal must not say a directive would pass.
    expect(ended.error).not.toHaveProperty("directivePasses");
  });
});

describe("two positions that may each direct the other, directing each other two minutes apart", () => {
  it("have no exemption, and end at the directive past the pair's day of 2,500", { timeout: 60_000 }, async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "direct", over: "team", to: ["peer"] }] } },
        teams: { pair: { ada: { role: "peer" }, bea: { role: "peer" } } },
      },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");
    // 2,490 between them earlier in the day.
    await staged([
      { sender: ada, recipient: bea, messages: 1_250 },
      { sender: bea, recipient: ada, messages: 1_240 },
    ]);

    const ended = await playing(async (exchange) => {
      for (let turn = 1; turn <= ENOUGH; turn += 1) {
        const at = LATER + (turn - 1) * 2 * MINUTE;
        const [from, to] = turn % 2 === 1 ? [ada, bea] : [bea, ada];
        const sent = await exchange.send(from, { to: toPosition(to), kind: "direct", at });
        if (!sent.ok) return { turn, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.turn).toBe(11);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "pair_per_day", bound: 2_500 });
    expect(ended.error).not.toHaveProperty("directivePasses");
  });
});

describe("a ring of three positions, each directing the next, a hop every 28 seconds, after 3,990 staged", () => {
  it("counts directives towards the sender's day, which refuses its first sender's 4,001st delivery", {
    timeout: 60_000,
  }, async () => {
    // Each directs the next one way, so the pair's day never refuses the ring, though the first pair passes 2,500.
    const [a, b, c] = await staffed(
      {
        roles: {
          a: { grants: [{ may: "direct", over: "topology", to: ["b"] }] },
          b: { grants: [{ may: "direct", over: "topology", to: ["c"] }] },
          c: { grants: [{ may: "direct", over: "topology", to: ["a"] }] },
        },
        teams: { ring: { a: { role: "a" }, b: { role: "b" }, c: { role: "c" } } },
      },
      ["ring/a", "ring/b", "ring/c"],
    );
    if (a === undefined || b === undefined || c === undefined) throw new Error("The ring was not staffed");
    const ring = [a, b, c] as const;
    await staged([{ sender: a, recipient: b, messages: 3_990 }]);

    const ended = await playing(async (exchange) => {
      for (let hop = 1; hop <= ENOUGH; hop += 1) {
        const at = LATER + (hop - 1) * 28 * SECOND;
        const from = ring[(hop - 1) % 3];
        const to = ring[hop % 3];
        if (from === undefined || to === undefined) throw new Error("The ring has three positions");
        const sent = await exchange.send(from, { to: toPosition(to), kind: "direct", at });
        if (!sent.ok) return { hop, from, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.hop).toBe(31);
    expect(ended.from).toBe(a);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "sender_per_day", bound: 4_000 });
  });
});

describe("a worker that has reached every bound of its pair with the lead", () => {
  let lead: Session;
  let worker: Session;
  /** The time of the worker's last send, its 120th to the lead in the hour and its 2,500th of the day. */
  let last: number;
  /** The 50 deliveries the lead was handed and has not acked. */
  let notTaken: readonly DeliveryId[];
  beforeEach(async () => {
    const staffedTeam = await staffed({ teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } }, [
      "payments/lead",
      "payments/worker",
    ]);
    const [first, second] = staffedTeam;
    if (first === undefined || second === undefined) throw new Error("The team was not staffed");
    lead = first;
    worker = second;
    // 2,380 informs earlier in the day, then 120 twenty seconds apart: 2,500 in the day and 120 in its last hour.
    // The lead acks receipt of the first 70 of the 120 only, so 50 are not taken.
    await staged([{ sender: worker, recipient: lead, messages: 2_380 }]);
    notTaken = [];
    last = await playing(async (exchange) => {
      let at = LATER;
      for (let sent = 1; sent <= 120; sent += 1) {
        at = LATER + (sent - 1) * 20 * SECOND;
        const result = await exchange.send(worker, { to: toPosition(lead), kind: "inform", at });
        if (!result.ok) throw new Error(`Send ${sent} was refused: ${JSON.stringify(result.error)}`);
        const handed = await exchange.take(lead, at, { ack: sent <= 70 ? "all" : "none" });
        if (sent > 70) notTaken = [...notTaken, ...handed];
      }
      return at;
    });
  }, 120_000);

  it("is refused a send to the lead, told mail not taken before any rate", async () => {
    const refused = await playing((exchange) =>
      exchange.send(worker, { to: toPosition(lead), kind: "inform", at: last + SECOND }),
    );

    expect(refused).toEqual({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "mail_not_taken",
        bound: 50,
        recipient: { kind: "position", position: lead.position },
      },
    });
  });

  it("is told an empty body or a reference that is not a URI, not the limit, which is judged last", async () => {
    const [empty, badReference] = await playing(async (exchange) => [
      await exchange.send(worker, { to: toPosition(lead), kind: "inform", at: last + SECOND, body: "" }),
      await exchange.send(worker, {
        to: toPosition(lead),
        kind: "inform",
        at: last + 2 * SECOND,
        reference: "not a reference",
      }),
    ]);

    expect(empty).toMatchObject({ ok: false, error: { code: "message_body_empty" } });
    expect(badReference).toMatchObject({ ok: false, error: { code: "message_reference_invalid" } });
  });

  it("is still directed by its lead, whose inform the pair's day refuses as one that would pass as a directive", async () => {
    const [directed, informed] = await playing(async (exchange) => [
      await exchange.send(lead, { to: toPosition(worker), kind: "direct", at: last + SECOND }),
      await exchange.send(lead, { to: toPosition(worker), kind: "inform", at: last + 2 * SECOND }),
    ]);

    expect(directed?.ok).toBe(true);
    expect(informed).toMatchObject({
      ok: false,
      error: {
        code: "send_limit_reached",
        limit: "pair_per_day",
        bound: 2_500,
        recipient: { kind: "position", position: worker.position },
        directivePasses: true,
      },
    });
  });

  it("can still write to the owners, and is answered 429 over HTTP for the lead", async () => {
    const toOwners = await playing((exchange) =>
      exchange.send(worker, { to: TO_OWNERS, kind: "inform", at: last + SECOND }),
    );
    const answer = await world.post(
      "send",
      {
        commandId: "over-http",
        topology: "build",
        to: { kind: "position", position: lead.position },
        kind: "inform",
        body: "once more",
      },
      { authorization: `Bearer ${worker.token}`, now: last + 2 * SECOND },
    );

    expect(toOwners.ok).toBe(true);
    expect(answer.status).toBe(429);
    expect(answer.body).toMatchObject({ error: { code: "send_limit_reached", limit: "mail_not_taken", bound: 50 } });
  });

  it("is given the stored refusal on a retry, though the lead has taken its mail since", async () => {
    const request = {
      commandId: "retried",
      topology: "build",
      to: { kind: "position", position: lead.position },
      kind: "inform",
      body: "once more",
    };
    const first = await world.post("send", request, { authorization: `Bearer ${worker.token}`, now: last + SECOND });
    await playing((exchange) => exchange.ack(lead, { deliveries: notTaken, at: last + 2 * SECOND }));
    const retried = await world.post("send", request, {
      authorization: `Bearer ${worker.token}`,
      now: last + 3 * SECOND,
    });
    const fresh = await world.post(
      "send",
      { ...request, commandId: "fresh" },
      { authorization: `Bearer ${worker.token}`, now: last + 3 * SECOND },
    );

    expect(first.status).toBe(429);
    expect(retried).toEqual(first);
    // A new command is judged afresh: the mail is taken, and the pair's day refuses it now.
    expect(fresh.body).toMatchObject({ error: { code: "send_limit_reached", limit: "pair_per_day", bound: 2_500 } });
  });
});

describe("a send past an hour's bound", () => {
  it("to a position it has written to 120 times in the hour is refused for the pair's hour, with when it may send", {
    timeout: 60_000,
  }, async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "message", over: "team", to: ["peer"] }] } },
        teams: { pair: { ada: { role: "peer" }, bea: { role: "peer" } } },
      },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");

    const ended = await playing(async (exchange) => {
      for (let sent = 1; sent <= ENOUGH; sent += 1) {
        const at = START + (sent - 1) * 30 * SECOND;
        const result = await exchange.send(ada, { to: toPosition(bea), kind: "inform", at });
        if (!result.ok) return { sent, error: result.error };
        await exchange.take(bea, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.sent).toBe(121);
    expect(ended.error).toEqual({
      code: "send_limit_reached",
      limit: "pair_per_hour",
      bound: 120,
      recipient: { kind: "position", position: bea.position },
      nextAt: FIRST_MINUTE_LEAVES_HOUR,
    });
  });

  it("to the owners, written to 120 times in the hour, is refused for the pair's hour, with the owners named", {
    timeout: 60_000,
  }, async () => {
    const [worker] = await staffed({ teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } }, [
      "payments/worker",
    ]);
    if (worker === undefined) throw new Error("The worker was not staffed");

    const ended = await playing(async (exchange) => {
      for (let sent = 1; sent <= ENOUGH; sent += 1) {
        const at = START + (sent - 1) * 30 * SECOND;
        const result = await exchange.send(worker, { to: TO_OWNERS, kind: "inform", at });
        if (!result.ok) return { sent, error: result.error };
      }
      throw new Error("No send was refused");
    });

    expect(ended.sent).toBe(121);
    expect(ended.error).toEqual({
      code: "send_limit_reached",
      limit: "pair_per_hour",
      bound: 120,
      recipient: { kind: "person_role", role: "owner" },
      nextAt: FIRST_MINUTE_LEAVES_HOUR,
    });
  });

  it("by a lead that directs six workers in turn, each under the pair's hour, is refused at the 301st for the sender's hour", {
    timeout: 120_000,
  }, async () => {
    const workers = ["w1", "w2", "w3", "w4", "w5", "w6"];
    const staffedTeam = await staffed(
      {
        teams: {
          payments: {
            lead: { role: "lead" },
            ...Object.fromEntries(workers.map((name) => [name, { role: "worker" }])),
          },
        },
      },
      ["payments/lead", ...workers.map((name) => `payments/${name}`)],
    );
    const [lead, ...directed] = staffedTeam;
    if (lead === undefined || directed.length !== workers.length) throw new Error("The team was not staffed");

    const ended = await playing(async (exchange) => {
      for (let sent = 1; sent <= ENOUGH; sent += 1) {
        const at = START + (sent - 1) * 10 * SECOND;
        const to = directed[(sent - 1) % directed.length];
        if (to === undefined) throw new Error("The lead directs six workers");
        const result = await exchange.send(lead, { to: toPosition(to), kind: "direct", at });
        if (!result.ok) return { sent, error: result.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.sent).toBe(301);
    expect(ended.error).toEqual({
      code: "send_limit_reached",
      limit: "sender_per_hour",
      bound: 300,
      nextAt: FIRST_MINUTE_LEAVES_HOUR,
    });
  });
});

describe("a lead's directives played against a worker's informs, two minutes apart", () => {
  it("count both ways towards the pair's day, which ends the worker's informs and never the lead's directives", {
    timeout: 60_000,
  }, async () => {
    const [lead, worker] = await staffed(
      { teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } },
      ["payments/lead", "payments/worker"],
    );
    if (lead === undefined || worker === undefined) throw new Error("The team was not staffed");
    // 2,490 between them earlier in the day.
    await staged([
      { sender: worker, recipient: lead, messages: 1_250 },
      { sender: lead, recipient: worker, messages: 1_240 },
    ]);

    const ended = await playing(async (exchange) => {
      for (let turn = 1; turn <= ENOUGH; turn += 1) {
        const at = LATER + (turn - 1) * 2 * MINUTE;
        const [from, to, kind] = turn % 2 === 1 ? [lead, worker, "direct" as const] : [worker, lead, "inform" as const];
        const result = await exchange.send(from, { to: toPosition(to), kind, at });
        if (!result.ok) return { turn, from, error: result.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    // The 2,500th message is the worker's 5th inform; the lead's next directive passes, and the worker's next is refused.
    expect(ended.turn).toBe(12);
    expect(ended.from).toBe(worker);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "pair_per_day", bound: 2_500 });
  });
});

describe("a position that writes to itself", () => {
  it("is counted once for each message, so the pair's day ends it at the 51st after 2,450, not at once", {
    timeout: 60_000,
  }, async () => {
    const [worker] = await staffed(
      {
        roles: { worker: { grants: [{ may: "message", over: "team" }] } },
        teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } },
      },
      ["payments/worker"],
    );
    if (worker === undefined) throw new Error("The worker was not staffed");
    await staged([{ sender: worker, recipient: worker, messages: 2_450 }]);

    const ended = await playing(async (exchange) => {
      for (let sent = 1; sent <= ENOUGH; sent += 1) {
        const at = LATER + (sent - 1) * 2 * MINUTE;
        const result = await exchange.send(worker, { to: toPosition(worker), kind: "inform", at });
        if (!result.ok) return { sent, error: result.error };
        await exchange.take(worker, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.sent).toBe(51);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "pair_per_day", bound: 2_500 });
  });
});

describe("a topology that sets its own limits (#381, step 3)", () => {
  const PAIR = {
    roles: { peer: { grants: [{ may: "message", over: "team", to: ["peer"] }] } },
  } as const;

  /** Sends from `from` to `to` 20 seconds apart, `to` taking each, until one is refused or `most` pass. */
  async function sendsUntilRefused(
    from: Session,
    to: Session,
    options: { readonly most: number; readonly from: number },
  ) {
    return playing(async (exchange) => {
      for (let sent = 1; sent <= options.most; sent += 1) {
        const at = options.from + (sent - 1) * 20 * SECOND;
        const result = await exchange.send(from, { to: toPosition(to), kind: "inform", at });
        if (!result.ok) return { sent, error: result.error };
        await exchange.take(to, at);
      }
      return { sent: options.most };
    });
  }

  it("holds a sender to its team's bound: the 3rd send of the hour passes and the 4th is refused at 3", async () => {
    const [ada, bea] = await staffed(
      { ...PAIR, teams: { pair: { limits: { pair_per_hour: 3 }, ada: { role: "peer" }, bea: { role: "peer" } } } },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");
    const ended = await sendsUntilRefused(ada, bea, { most: 10, from: START });
    expect(ended).toMatchObject({ sent: 4, error: { code: "send_limit_reached", limit: "pair_per_hour", bound: 3 } });
  });

  it("takes the nearest setting: a team's own over the top level's, and the top level's for a team that sets none", async () => {
    const [ada, bea, cal, dee] = await staffed(
      {
        ...PAIR,
        limits: { pair_per_hour: 2 },
        teams: {
          near: { limits: { pair_per_hour: 4 }, ada: { role: "peer" }, bea: { role: "peer" } },
          far: { cal: { role: "peer" }, dee: { role: "peer" } },
        },
      },
      ["near/ada", "near/bea", "far/cal", "far/dee"],
    );
    if (ada === undefined || bea === undefined || cal === undefined || dee === undefined) {
      throw new Error("The teams were not staffed");
    }
    expect(await sendsUntilRefused(ada, bea, { most: 10, from: START })).toMatchObject({
      sent: 5,
      error: { bound: 4 },
    });
    expect(await sendsUntilRefused(cal, dee, { most: 10, from: START })).toMatchObject({
      sent: 3,
      error: { bound: 2 },
    });
  });

  it("holds a send between two teams to its sender's team, whichever way it goes, never the recipient's", async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "message", over: "topology", to: ["peer"] }] } },
        teams: {
          tight: { limits: { pair_per_hour: 2 }, ada: { role: "peer" } },
          loose: { limits: { pair_per_hour: 5 }, bea: { role: "peer" } },
        },
      },
      ["tight/ada", "loose/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The teams were not staffed");
    expect(await sendsUntilRefused(ada, bea, { most: 10, from: START })).toMatchObject({
      sent: 3,
      error: { code: "send_limit_reached", limit: "pair_per_hour", bound: 2 },
    });
    expect(await sendsUntilRefused(bea, ada, { most: 10, from: START + 2 * HOUR })).toMatchObject({
      sent: 6,
      error: { code: "send_limit_reached", limit: "pair_per_hour", bound: 5 },
    });
  });

  it.each(["owner", "admin"] as const)(
    "refuses the whole people send at the %s limit, even for one dual holder",
    async (role) => {
      const [worker] = await staffed(
        { teams: { payments: { limits: { pair_per_hour: 2 }, lead: { role: "lead" }, worker: { role: "worker" } } } },
        ["payments/worker"],
      );
      if (!worker) throw new Error("The worker was not staffed");
      resultOf(
        await world.post(
          "bind_role",
          { commandId: "admin", topology: "build", role: "admin", person: "ada" },
          { ...ADA, now: START },
        ),
      );
      await playing(async (exchange) => {
        const selected = { kind: "person_role", role } as const;
        const to = { kind: "people" } as const;
        expect((await exchange.send(worker, { to: selected, kind: "inform", at: START + SECOND })).ok).toBe(true);
        expect((await exchange.send(worker, { to, kind: "inform", at: START + 2 * SECOND })).ok).toBe(true);
        expect(await exchange.send(worker, { to, kind: "inform", at: START + 3 * SECOND })).toMatchObject({
          ok: false,
          error: { code: "send_limit_reached", limit: "pair_per_hour", recipient: selected },
        });
        expect(
          (
            await exchange.send(worker, {
              to: { kind: "person_role", role: role === "owner" ? "admin" : "owner" },
              kind: "inform",
              at: START + 4 * SECOND,
            })
          ).ok,
        ).toBe(true);
      });
    },
  );

  it("holds a send to the owners to the team's pair_per_hour, not the default: the 4th of the hour is refused at 3", async () => {
    const [worker] = await staffed(
      {
        teams: {
          payments: { limits: { pair_per_hour: 3 }, lead: { role: "lead" }, worker: { role: "worker" } },
        },
      },
      ["payments/worker"],
    );
    if (worker === undefined) throw new Error("The worker was not staffed");
    const ended = await playing(async (exchange) => {
      for (let sent = 1; sent <= 10; sent += 1) {
        const result = await exchange.send(worker, { to: TO_OWNERS, kind: "inform", at: START + sent * 20 * SECOND });
        if (!result.ok) return { sent, error: result.error };
      }
      return { sent: 10 };
    });
    expect(ended).toMatchObject({
      sent: 4,
      error: { code: "send_limit_reached", limit: "pair_per_hour", bound: 3, recipient: TO_OWNERS },
    });
  });

  it("holds each side of a pair across two teams to its own team's day on the count of both, so one is refused while the other goes on", async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "message", over: "topology", to: ["peer"] }] } },
        teams: {
          tight: { limits: { pair_per_day: 3 }, ada: { role: "peer" } },
          loose: { limits: { pair_per_day: 6 }, bea: { role: "peer" } },
        },
      },
      ["tight/ada", "loose/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The teams were not staffed");
    expect(await sendsUntilRefused(ada, bea, { most: 10, from: START })).toMatchObject({
      sent: 4,
      error: { code: "send_limit_reached", limit: "pair_per_day", bound: 3 },
    });
    // The pair's count is three now: bea, at six, may send three more.
    expect(await sendsUntilRefused(bea, ada, { most: 10, from: START + HOUR })).toMatchObject({
      sent: 4,
      error: { code: "send_limit_reached", limit: "pair_per_day", bound: 6 },
    });
    const refusedAgain = await sendsUntilRefused(ada, bea, { most: 1, from: START + 2 * HOUR });
    expect(refusedAgain).toMatchObject({ sent: 1, error: { limit: "pair_per_day", bound: 3 } });
  });

  it("lets a send through past the default at a bound of none: the 51st delivery not taken passes", async () => {
    const [ada, bea] = await staffed(
      {
        ...PAIR,
        teams: { pair: { limits: { mail_not_taken: "none" }, ada: { role: "peer" }, bea: { role: "peer" } } },
      },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");
    const sent = await playing(async (exchange) => {
      for (let count = 1; count <= 51; count += 1) {
        const result = await exchange.send(ada, {
          to: toPosition(bea),
          kind: "inform",
          at: START + count * 3 * SECOND,
        });
        if (!result.ok) return { count, error: result.error };
      }
      return { count: 51 };
    });
    expect(sent).toEqual({ count: 51 });
  });

  it("holds the sender to an apply that changes only the limits at once, with no drain and no new position", async () => {
    const document = (perHour: number) => ({
      ...PAIR,
      teams: { pair: { limits: { pair_per_hour: perHour }, ada: { role: "peer" }, bea: { role: "peer" } } },
    });
    const [ada, bea] = await staffed(document(10), ["pair/ada", "pair/bea"]);
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");
    expect(await sendsUntilRefused(ada, bea, { most: 3, from: START })).toEqual({ sent: 3 });

    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          {
            commandId: "apply-limits",
            topology: "build",
            baseVersion: 1,
            document: { topology: "build", ...document(4) },
          },
          { ...ADA, now: START + MINUTE },
        ),
      ),
    );
    expect(applied.version).toBe(2);
    expect(applied.positions.map(({ id }) => id).sort()).toEqual([ada.position, bea.position].sort());

    // Three already sent this hour, so the 4th passes and the 5th is refused at the new bound.
    expect(await sendsUntilRefused(ada, bea, { most: 10, from: START + 2 * MINUTE })).toMatchObject({
      sent: 2,
      error: { code: "send_limit_reached", limit: "pair_per_hour", bound: 4 },
    });
  });
});
