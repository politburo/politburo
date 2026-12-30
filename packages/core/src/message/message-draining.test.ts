import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bound,
  ELSEWHERE,
  type MessageWorld,
  messageWorld,
  PROD,
  sendingAt,
  teamApplied,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import type { PositionCreated } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import {
  type PositionKey,
  parsePositionKey,
  parseTeamPath,
  roleName,
  topologyName,
} from "../topology-document/topology-names.ts";
import type { SendMessage } from "./message.ts";

// Given a topology whose second version no longer holds a bound position's
// key, so that position drains, when SendMessage names it, then the send
// judged at the version the draining position last held, or a refusal that
// stores nothing. Nothing writes a drain yet, so the apply that makes one is
// given as the events it would record, and the topology is loaded to show the
// log is one an apply could have written.

const BUILD = made(topologyName("build"));

/**
 * `payments`, whose lead directs the team `cards` inside it, whose own lead
 * directs its two devs. A dev may message its team: its lead and its peer,
 * but not the lead of `payments`, which a dev's grants do not reach.
 */
function document(devs: number, cardsLimits?: object) {
  const normalised = normaliseTopology({
    topology: "build",
    roles: { dev: { grants: [{ may: "message", over: "team" }] } },
    teams: {
      payments: {
        lead: { role: "lead" },
        teams: {
          cards: {
            ...(cardsLimits === undefined ? {} : { limits: cardsLimits }),
            lead: { role: "lead" },
            dev: { role: "dev", count: devs },
          },
        },
      },
    },
  });
  if (!normalised.ok) throw new Error("The given topology does not normalise");
  return normalised.value;
}

const IDS: Readonly<Record<string, string>> = {
  "payments/lead": "position-1",
  "payments/cards/lead": "position-2",
  "payments/cards/dev-1": "position-3",
  "payments/cards/dev-2": "position-4",
};
const PAYMENTS_LEAD = id("payments/lead");
const CARDS_LEAD = id("payments/cards/lead");
const PEER = id("payments/cards/dev-1");
const DRAINING = id("payments/cards/dev-2");

function id(key: string): PositionId {
  const found = IDS[key];
  if (found === undefined) throw new Error(`No position ${key}`);
  return made(positionId(found));
}

function entry(key: PositionKey): { readonly key: PositionKey; readonly id: PositionId } {
  return { key, id: id(key) };
}

const keyed = (key: string): PositionKey => made(parsePositionKey(key));

function applied(version: 1 | 2, cardsLimits?: object): TopologyApplied {
  const at = document(version === 1 ? 2 : 1, cardsLimits);
  const keys = at.positions.map((each) => each.key);
  return {
    type: "TopologyApplied",
    v: 6,
    stream: { kind: "topology", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500 + version)),
    commandId: command(`apply-${version}`),
    payload: {
      version,
      document: at,
      grants: grantSet(at),
      positions: keys.map(entry),
      added: version === 1 ? keys : [],
      kept: version === 1 ? [] : keys,
      // The apply that drops the second dev lists it, as every apply that drops a key does.
      retired: version === 1 ? [] : [entry(keyed("payments/cards/dev-2"))],
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
}

function created(key: string): PositionCreated {
  const [team, role] = key === "payments/lead" ? ["payments", "lead"] : ["payments/cards", key.split("/")[2] ?? ""];
  return {
    type: "PositionCreated",
    v: 2,
    stream: { kind: "position", id: id(key) },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(501)),
    commandId: command("apply-1"),
    payload: {
      topology: BUILD,
      topologyVersion: 1,
      key: keyed(key),
      team: made(parseTeamPath(team)),
      role: made(roleName(role.replace(/-\d+$/, ""))),
      origin: { kind: "apply" },
    },
  };
}

/** An event the apply of version 2 records on a position's stream. */
function onPosition(position: PositionId, type: string, payload: NewEvent["payload"]): NewEvent {
  return {
    type,
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800)),
    commandId: command("apply-2"),
    payload,
  };
}

/** The events each test is given, the apply of version 2 as `second` gives it. */
function givens(second: TopologyApplied = applied(2)): readonly NewEvent[] {
  return [
    applied(1),
    ...Object.keys(IDS).map(created),
    firstOwnerBound("ada"),
    bound(PAYMENTS_LEAD, 1),
    bound(CARDS_LEAD, 1),
    bound(PEER, 1),
    bound(DRAINING, 1),
    second,
    onPosition(PAYMENTS_LEAD, "PositionVersionApplied", { topologyVersion: 2 }),
    onPosition(CARDS_LEAD, "PositionVersionApplied", { topologyVersion: 2 }),
    onPosition(PEER, "PositionVersionApplied", { topologyVersion: 2 }),
    onPosition(DRAINING, "PositionDrainApplied", { topologyVersion: 2, generation: 1 }),
    teamApplied("prod", { lead: ELSEWHERE, worker: "position-8" }),
    {
      type: "PositionCreated",
      v: 2,
      stream: { kind: "position", id: ELSEWHERE },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(500)),
      commandId: command("apply-prod"),
      payload: {
        topology: PROD,
        topologyVersion: 1,
        key: keyed("payments/lead"),
        team: made(parseTeamPath("payments")),
        role: made(roleName("lead")),
        origin: { kind: "apply" },
      },
    },
    firstOwnerBound("grace", "prod"),
    bound(ELSEWHERE, 1),
  ];
}

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld();
  await world.given(...givens());
});
afterEach(() => world.dispose());

/** How many events the world is given before each test. */
const GIVEN = 19;

function send(
  from: PositionId | "ada",
  to: PositionId | "owners",
  kind: SendMessage["kind"],
  overrides: Partial<SendMessage> = {},
): SendMessage {
  return {
    commandId: command("send"),
    topology: BUILD,
    sender: from === "ada" ? { kind: "person", person: "ada" } : { kind: "position", position: from, generation: 1 },
    to: to === "owners" ? { kind: "person_role", role: "owner" } : { kind: "position", position: to },
    kind,
    body: "Hand over what you hold.",
    ...overrides,
  };
}

async function expectNothingStored(): Promise<void> {
  expect(await world.log()).toHaveLength(GIVEN);
  expect(await world.bodies()).toEqual([]);
  expect(world.notices()).toEqual([]);
}

it("is given a log an apply could have written: the topology at version 2, which holds the draining key no longer", async () => {
  const { model } = await world.loadTopology(BUILD);

  expect(model.state.status === "applied" && model.state.version).toBe(2);
  expect(model.at(2)?.positions.map((each) => each.key)).not.toContain("payments/cards/dev-2");
  expect(model.at(1)?.positions.map((each) => each.key)).toContain("payments/cards/dev-2");
});

describe("a send to a draining position", () => {
  it("goes through from a supervisor directing it, judged at the version the position last held", async () => {
    const result = await world.send(send(CARDS_LEAD, DRAINING, "direct"), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [message] = (await world.log()).slice(GIVEN);
    expect(message).toMatchObject({
      type: "MessageStored",
      payload: {
        stamp: {
          actedAs: "position",
          topology: "build",
          topologyVersion: 1,
          membership: { team: "payments/cards", role: "lead" },
          grantKind: "direct",
        },
      },
    });
    expect(world.notices()).toEqual([DRAINING]);
  });

  it("holds its sender to the sender's own limits, of the current version, and not the drained version's (#381, step 3)", async () => {
    // Version 2, which drains the second dev, also holds the team cards to one send an hour from each
    // sender. The lead's send to the draining dev is judged at version 1, which set no limits, and its
    // sender is still held to version 2's: one send to a live peer, and the next to the dev is refused.
    const limited = messageWorld();
    try {
      await limited.given(...givens(applied(2, { sender_per_hour: 1 })));
      expect((await limited.send(send(CARDS_LEAD, PEER, "direct"), sendingAt(5_000, "first"))).ok).toBe(true);
      const result = await limited.send(
        send(CARDS_LEAD, DRAINING, "inform", { commandId: command("send-again") }),
        sendingAt(6_000, "second"),
      );
      expect(!result.ok && result.error).toMatchObject({
        code: "send_limit_reached",
        limit: "sender_per_hour",
        bound: 1,
      });
    } finally {
      limited.dispose();
    }
  });

  it("goes through from a supervisor informing it", async () => {
    const result = await world.send(send(CARDS_LEAD, DRAINING, "inform"), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });

  it("goes through from a supervisor further up, whose grant to direct reaches the teams inside its own", async () => {
    const result = await world.send(send(PAYMENTS_LEAD, DRAINING, "direct"), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });

  it("goes through from an owner, who supervises every position", async () => {
    const result = await world.send(send("ada", DRAINING, "direct"), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [message] = (await world.log()).slice(GIVEN);
    expect(message).toMatchObject({
      type: "MessageStored",
      payload: { stamp: { actedAs: "person", topologyVersion: 1, person: "ada", role: "owner", grantKind: "direct" } },
    });
  });

  it("is position_draining from a peer that could message it at that version but does not supervise it, and stores nothing", async () => {
    const result = await world.send(send(PEER, DRAINING, "inform"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });

  it("is message_recipient_unknown to one of another topology, as a retired one of another topology is", async () => {
    const result = await world.send(send(ELSEWHERE, DRAINING, "inform", { topology: PROD }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_recipient_unknown" } });
    await expectNothingStored();
  });
});

describe("a send from a draining position", () => {
  it("goes through informing a supervisor, stamped with the grant it held at the version it last held", async () => {
    const result = await world.send(send(DRAINING, CARDS_LEAD, "inform"), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [message] = (await world.log()).slice(GIVEN);
    expect(message).toMatchObject({
      type: "MessageStored",
      payload: {
        stamp: {
          actedAs: "position",
          topologyVersion: 1,
          membership: { team: "payments/cards", role: "dev" },
          grantKind: "message",
        },
      },
    });
    expect(world.notices()).toEqual([CARDS_LEAD]);
  });

  it("is held to the limits of the version it drains from, and not the current version's (#381, step 3)", async () => {
    // Version 2, which drains the second dev, holds the team cards to one send an hour from each sender.
    // The dev drains from version 1, which set no limits, so its second send in the hour still goes through.
    const limited = messageWorld();
    try {
      await limited.given(...givens(applied(2, { sender_per_hour: 1 })));
      expect((await limited.send(send(DRAINING, CARDS_LEAD, "inform"), sendingAt(5_000, "first"))).ok).toBe(true);
      const result = await limited.send(
        send(DRAINING, CARDS_LEAD, "inform", { commandId: command("send-again") }),
        sendingAt(6_000, "second"),
      );
      expect(result.ok).toBe(true);
    } finally {
      limited.dispose();
    }
  });

  it("goes through informing the owners", async () => {
    const result = await world.send(send(DRAINING, "owners", "inform"), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });

  it("is position_draining directing a supervisor, and stores nothing", async () => {
    const result = await world.send(send(DRAINING, CARDS_LEAD, "direct"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });

  it("is position_draining directing the owners", async () => {
    const result = await world.send(send(DRAINING, "owners", "direct"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });

  it("is position_draining informing a peer it could message at that version, since a peer is no supervisor", async () => {
    const result = await world.send(send(DRAINING, PEER, "inform"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });

  it("is send_not_authorised informing a supervisor its own grants never reached, since a drain widens nothing", async () => {
    const result = await world.send(send(DRAINING, PAYMENTS_LEAD, "inform"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "send_not_authorised", grantKind: "message" } });
    await expectNothingStored();
  });

  it("is message_sender_not_current from a session other than the one the drain narrowed", async () => {
    const result = await world.send(
      send(DRAINING, CARDS_LEAD, "inform", {
        sender: { kind: "position", position: DRAINING, generation: 2 },
      }),
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "message_sender_not_current" } });
    await expectNothingStored();
  });

  it("is message_sender_unknown from one of another topology, so no fault tells the sender of it", async () => {
    const result = await world.send(send(DRAINING, ELSEWHERE, "inform", { topology: PROD }), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "message_sender_unknown" } });
    await expectNothingStored();
  });
});
