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
/** Late enough that a whole day of sends falls after the epoch's first day. */
const START = 1_000 * MINUTE;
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
    options: { readonly to: Addressee; readonly kind: MessageKind; readonly at: number },
  ): ReturnType<Core["sendMessage"]> {
    return this.#core.sendMessage(this.#host, {
      command: {
        commandId: this.#newCommand(),
        topology: TOPOLOGY,
        sender: { kind: "position", position: made(positionId(from.position)), generation: 1 },
        to: options.to,
        kind: options.kind,
        body: "the next turn",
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

describe("two sessions that answer each other two minutes apart", () => {
  it("end at the 301st message, refused for the pair's day, ten hours in", { timeout: 120_000 }, async () => {
    // Two workers that may each message the other: neither directs, so the pair's day refuses either side.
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
        const at = START + (turn - 1) * 2 * MINUTE;
        const [from, to] = turn % 2 === 1 ? [ada, bea] : [bea, ada];
        const sent = await exchange.send(from, { to: toPosition(to), kind: "inform", at });
        if (!sent.ok) return { turn, at, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.turn).toBe(301);
    expect(ended.at - START).toBe(600 * MINUTE);
    expect(ended.error).toMatchObject({
      code: "send_limit_reached",
      limit: "pair_per_day",
      bound: 300,
      recipient: { kind: "position", position: bea.position },
    });
    expect(ended.error).not.toHaveProperty("directivePasses");
  });
});

describe("two positions that may each direct the other, directing each other two minutes apart", () => {
  it("have no exemption, and end at the 301st directive, refused for the pair's day", {
    timeout: 120_000,
  }, async () => {
    const [ada, bea] = await staffed(
      {
        roles: { peer: { grants: [{ may: "direct", over: "team", to: ["peer"] }] } },
        teams: { pair: { ada: { role: "peer" }, bea: { role: "peer" } } },
      },
      ["pair/ada", "pair/bea"],
    );
    if (ada === undefined || bea === undefined) throw new Error("The pair was not staffed");

    const ended = await playing(async (exchange) => {
      for (let turn = 1; turn <= ENOUGH; turn += 1) {
        const at = START + (turn - 1) * 2 * MINUTE;
        const [from, to] = turn % 2 === 1 ? [ada, bea] : [bea, ada];
        const sent = await exchange.send(from, { to: toPosition(to), kind: "direct", at });
        if (!sent.ok) return { turn, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.turn).toBe(301);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "pair_per_day", bound: 300 });
  });
});

describe("a ring of three positions, each directing the next, a hop every 28 seconds", () => {
  it("passes every bound of a pair, and ends at its first sender's 1,001st directive of the day", {
    timeout: 300_000,
  }, async () => {
    // Each directs the next one way, so the pair's day never refuses the ring, though each pair passes 300.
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

    const ended = await playing(async (exchange) => {
      for (let hop = 1; hop <= ENOUGH; hop += 1) {
        const at = START + (hop - 1) * 28 * SECOND;
        const from = ring[(hop - 1) % 3];
        const to = ring[hop % 3];
        if (from === undefined || to === undefined) throw new Error("The ring has three positions");
        const sent = await exchange.send(from, { to: toPosition(to), kind: "direct", at });
        if (!sent.ok) return { hop, at, from, error: sent.error };
        await exchange.take(to, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.hop).toBe(3_001);
    expect(ended.from).toBe(a);
    expect(ended.at - START).toBeLessThan(24 * HOUR);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "sender_per_day", bound: 1_000 });
  });
});

describe("a worker that has reached every bound of its pair with the lead", () => {
  let lead: Session;
  let worker: Session;
  /** The time of the worker's last send, its 300th to the lead. */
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
    // 240 informs five minutes apart, then 60 a minute apart: 300 in the day and 60 in its last hour.
    // The lead acks receipt of the first 250 only, so 50 are not taken.
    notTaken = [];
    last = await playing(async (exchange) => {
      let at = START;
      for (let sent = 1; sent <= 300; sent += 1) {
        at = sent <= 240 ? START + (sent - 1) * 5 * MINUTE : START + 240 * 5 * MINUTE + (sent - 241) * MINUTE;
        const result = await exchange.send(worker, { to: toPosition(lead), kind: "inform", at });
        if (!result.ok) throw new Error(`Send ${sent} was refused: ${JSON.stringify(result.error)}`);
        const handed = await exchange.take(lead, at, { ack: sent <= 250 ? "all" : "none" });
        if (sent > 250) notTaken = [...notTaken, ...handed];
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
        bound: 300,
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
    expect(fresh.body).toMatchObject({ error: { code: "send_limit_reached", limit: "pair_per_day", bound: 300 } });
  });
});

describe("a position that writes to itself", () => {
  it("is counted once for each message, so the pair's day ends it at the 301st, not the 151st", {
    timeout: 120_000,
  }, async () => {
    const [worker] = await staffed(
      {
        roles: { worker: { grants: [{ may: "message", over: "team" }] } },
        teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } },
      },
      ["payments/worker"],
    );
    if (worker === undefined) throw new Error("The worker was not staffed");

    const ended = await playing(async (exchange) => {
      for (let sent = 1; sent <= ENOUGH; sent += 1) {
        const at = START + (sent - 1) * 2 * MINUTE;
        const result = await exchange.send(worker, { to: toPosition(worker), kind: "inform", at });
        if (!result.ok) return { sent, error: result.error };
        await exchange.take(worker, at);
      }
      throw new Error("No send was refused");
    });

    expect(ended.sent).toBe(301);
    expect(ended.error).toMatchObject({ code: "send_limit_reached", limit: "pair_per_day", bound: 300 });
  });
});
