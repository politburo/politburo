import { afterEach, describe, expect, it } from "vitest";
import { bound, type MessageWorld, messageWorld, sendingAt } from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import type { PositionCreated } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { type PositionKey, parsePositionKey, topologyName } from "../topology-document/topology-names.ts";
import type { SendMessage } from "./message.ts";

// Given a topology whose second version removes the team or the role a
// position held, so the position drains, when its supervisor at the version
// it last held sends to it, then the send goes through when the supervisor's
// own grant, as the current version gives it, reaches the drained position's
// last team path and role taken as if they still stood, and is
// `position_draining` when the same apply took that grant away or the grant
// no longer covers the path. As in `message-draining-grant.test.ts`, the
// applies are given as the events they would record.

const BUILD = made(topologyName("build"));

/** A lead in `pay` that keeps its key at both versions, and the key that drains. */
type Scenario = {
  readonly first: unknown;
  readonly second: unknown;
  readonly supervisor: string;
  /** The same apply drains the supervisor too. */
  readonly bothDrain?: boolean;
  readonly drains: string;
};

const LEAD_DIRECTS_NOT = { lead: { grants: [{ may: "message", over: "subtree" }] } };

/** Version 1: a lead in `pay`, and a worker in the team below it. */
const TEAM_BELOW = { pay: { lead: { role: "lead" }, teams: { cards: { worker: { role: "worker" } } } } };

/** Version 1: a lead in `pay`, and below it a holder of a declared role beside a clerk who stays. */
const ROLE_BELOW = {
  pay: {
    lead: { role: "lead" },
    teams: { cards: { holder: { role: "cardholder" }, clerk: { role: "worker" } } },
  },
};
const CARDHOLDER = { cardholder: { grants: [] } };

const TEAM_REMOVED: Scenario = {
  first: { topology: "build", teams: TEAM_BELOW },
  second: { topology: "build", teams: { pay: { lead: { role: "lead" } } } },
  supervisor: "pay/lead",
  drains: "pay/cards/worker",
};

const TEAM_AND_GRANT_REMOVED: Scenario = {
  ...TEAM_REMOVED,
  second: { topology: "build", roles: LEAD_DIRECTS_NOT, teams: { pay: { lead: { role: "lead" } } } },
};

const ROLE_REMOVED: Scenario = {
  first: { topology: "build", roles: CARDHOLDER, teams: ROLE_BELOW },
  second: {
    topology: "build",
    teams: { pay: { lead: { role: "lead" }, teams: { cards: { clerk: { role: "worker" } } } } },
  },
  supervisor: "pay/lead",
  drains: "pay/cards/holder",
};

const ROLE_AND_GRANT_REMOVED: Scenario = {
  ...ROLE_REMOVED,
  second: {
    topology: "build",
    roles: LEAD_DIRECTS_NOT,
    teams: { pay: { lead: { role: "lead" }, teams: { cards: { clerk: { role: "worker" } } } } },
  },
};

/** The team removed, and the lead given at version 2 a grant to direct its subtree but none to message it. */
const TEAM_AND_MESSAGE_GRANT_REMOVED: Scenario = {
  ...TEAM_REMOVED,
  second: {
    topology: "build",
    roles: { lead: { grants: [{ may: "direct", over: "subtree" }] } },
    teams: { pay: { lead: { role: "lead" } } },
  },
};

/**
 * Two pairs in `cards`, each of which may direct and message its team, so
 * each supervises the other, and a dev that may only message it; version 2
 * removes both roles, so all three drain, last held at version 1, beside a
 * clerk who stays.
 */
const PEERS_ROLE_REMOVED: Scenario = {
  first: {
    topology: "build",
    roles: {
      pair: {
        grants: [
          { may: "direct", over: "team" },
          { may: "message", over: "team" },
        ],
      },
      dev: { grants: [{ may: "message", over: "team" }] },
    },
    teams: {
      pay: {
        lead: { role: "lead" },
        teams: { cards: { pair: { role: "pair", count: 2 }, dev: { role: "dev" }, clerk: { role: "worker" } } },
      },
    },
  },
  second: {
    topology: "build",
    teams: { pay: { lead: { role: "lead" }, teams: { cards: { clerk: { role: "worker" } } } } },
  },
  supervisor: "pay/cards/pair-1",
  drains: "pay/cards/pair-2",
  bothDrain: true,
};

/** A chief whose grant to direct reaches its subtree at version 1, and its own team alone at version 2. */
const OUT_OF_REACH: Scenario = {
  first: {
    topology: "build",
    roles: { chief: { grants: [{ may: "direct", over: "subtree" }] } },
    teams: { pay: { chief: { role: "chief" }, teams: { cards: { worker: { role: "worker" } } } } },
  },
  second: {
    topology: "build",
    roles: { chief: { grants: [{ may: "direct", over: "team" }] } },
    teams: { pay: { chief: { role: "chief" } } },
  },
  supervisor: "pay/chief",
  drains: "pay/cards/worker",
};

function normalised(value: unknown): NormalisedTopology {
  const result = normaliseTopology(value);
  if (!result.ok) throw new Error(`The given topology does not normalise: ${JSON.stringify(result.error.issues)}`);
  return result.value;
}

/** Each key's id: the same at both versions, as an apply keeps it. */
function idOf(key: string): PositionId {
  return made(positionId(`position-${key.replaceAll("/", "-")}`));
}

const keyed = (key: string): PositionKey => made(parsePositionKey(key));

function events(scenario: Scenario): readonly NewEvent[] {
  const first = normalised(scenario.first);
  const second = normalised(scenario.second);
  const keysOf = (document: NormalisedTopology) => document.positions.map((each) => each.key);
  const keptKeys = keysOf(second);
  const applied = (version: 1 | 2): TopologyApplied => {
    const document = version === 1 ? first : second;
    const keys = keysOf(document);
    return {
      type: "TopologyApplied",
      v: 6,
      stream: { kind: "topology", id: "build" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(500 + version)),
      commandId: command(`apply-${version}`),
      payload: {
        version,
        document,
        grants: grantSet(document),
        positions: keys.map((key) => ({ key, id: idOf(key) })),
        added: version === 1 ? keys : [],
        kept: version === 1 ? [] : keys,
        retired:
          version === 1
            ? []
            : keysOf(first)
                .filter((key) => !keptKeys.includes(key))
                .map((key) => ({ key, id: idOf(key) })),
        terminated: [],
        appliedBy: { kind: "person", id: "ada" },
      },
    };
  };
  const created = first.positions.map(
    (position): PositionCreated => ({
      type: "PositionCreated",
      v: 2,
      stream: { kind: "position", id: idOf(position.key) },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(501)),
      commandId: command("apply-1"),
      payload: {
        topology: BUILD,
        topologyVersion: 1,
        key: position.key,
        team: position.team,
        role: position.role,
        origin: { kind: "apply" },
      },
    }),
  );
  const onPosition = (key: string, type: string, payload: NewEvent["payload"]): NewEvent => ({
    type,
    v: 1,
    stream: { kind: "position", id: idOf(key) },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800)),
    commandId: command("apply-2"),
    payload,
  });
  return [
    applied(1),
    ...created,
    firstOwnerBound("ada"),
    ...first.positions.map((position) => bound(idOf(position.key), 1)),
    applied(2),
    ...first.positions.map((position) =>
      keptKeys.includes(position.key)
        ? onPosition(position.key, "PositionVersionApplied", { topologyVersion: 2 })
        : onPosition(position.key, "PositionDrainApplied", { topologyVersion: 2, generation: 1 }),
    ),
  ];
}

let world: MessageWorld | undefined;
afterEach(() => world?.dispose());

async function given(scenario: Scenario): Promise<{ readonly world: MessageWorld; readonly count: number }> {
  const opened = messageWorld();
  world = opened;
  const all = events(scenario);
  await opened.given(...all);
  const { model } = await opened.loadTopology(BUILD);
  const keys = (version: number) => model.at(version)?.positions.map((each) => each.key);
  // The log is one an apply could have written: the drained key is gone at version 2, the supervisor's kept.
  expect(keys(1)).toContain(keyed(scenario.drains));
  expect(keys(2)).not.toContain(keyed(scenario.drains));
  // A supervisor the apply kept is at version 2; one the same apply drained is gone from it too.
  expect(keys(2)?.includes(keyed(scenario.supervisor))).toBe(!(scenario.bothDrain ?? false));
  return { world: opened, count: all.length };
}

function send(scenario: Scenario, from: "supervisor" | "ada", kind: SendMessage["kind"]): SendMessage {
  return {
    commandId: command("send"),
    topology: BUILD,
    sender:
      from === "ada"
        ? { kind: "person", person: "ada" }
        : { kind: "position", position: idOf(scenario.supervisor), generation: 1 },
    to: { kind: "position", position: idOf(scenario.drains) },
    kind,
    body: "Hand over what you hold.",
  };
}

async function expectRefused(scenario: Scenario, kind: SendMessage["kind"]): Promise<void> {
  const { world, count } = await given(scenario);
  const result = await world.send(send(scenario, "supervisor", kind), sendingAt(5_000));

  expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
  expect(await world.log()).toHaveLength(count);
  expect(await world.bodies()).toEqual([]);
  expect(world.notices()).toEqual([]);
}

async function expectDirected(scenario: Scenario, membership: { readonly team: string; readonly role: string }) {
  const { world, count } = await given(scenario);
  const result = await world.send(send(scenario, "supervisor", "direct"), sendingAt(5_000));

  expect(result.ok).toBe(true);
  const [message] = (await world.log()).slice(count);
  expect(message).toMatchObject({
    type: "MessageStored",
    payload: { stamp: { actedAs: "position", topologyVersion: 1, membership, grantKind: "direct" } },
  });
  expect(world.notices()).toEqual([idOf(scenario.drains)]);
}

async function expectOwnerDirects(scenario: Scenario): Promise<void> {
  const { world } = await given(scenario);
  const result = await world.send(send(scenario, "ada", "direct"), sendingAt(5_000));

  expect(result.ok).toBe(true);
}

describe("a send to a position drained by an apply that removed its whole team", () => {
  it("goes through from a lead whose own grant to direct over its subtree the apply kept, the drained team path taken as if it still stood", async () => {
    await expectDirected(TEAM_REMOVED, { team: "pay", role: "lead" });
  });

  it("is position_draining from that lead, directing or informing, when the same apply took its grant to direct away", async () => {
    await expectRefused(TEAM_AND_GRANT_REMOVED, "direct");
    await world?.dispose();
    await expectRefused(TEAM_AND_GRANT_REMOVED, "inform");
  });

  it("goes through from an owner, whose built-in grant reaches it whatever the apply removed", async () => {
    await expectOwnerDirects(TEAM_AND_GRANT_REMOVED);
  });

  it("is position_draining informing it from a lead whose grant to message the same apply took away, though its grant to direct is kept", async () => {
    await expectRefused(TEAM_AND_MESSAGE_GRANT_REMOVED, "inform");
  });

  it("goes through directing it from that lead, whose grant to direct the apply kept", async () => {
    await expectDirected(TEAM_AND_MESSAGE_GRANT_REMOVED, { team: "pay", role: "lead" });
  });
});

describe("a send to a position drained by an apply that removed its role", () => {
  it("goes through from a lead whose own grant to direct over its subtree the apply kept, the drained role taken as if it still stood", async () => {
    await expectDirected(ROLE_REMOVED, { team: "pay", role: "lead" });
  });

  it("is position_draining from that lead when the same apply took its grant to direct away", async () => {
    await expectRefused(ROLE_AND_GRANT_REMOVED, "direct");
  });

  it("goes through from an owner, whose built-in grant reaches it whatever the apply removed", async () => {
    await expectOwnerDirects(ROLE_AND_GRANT_REMOVED);
  });
});

describe("a send to a draining position from a supervisor whose grant no longer covers its path", () => {
  it("is position_draining, though the grant to direct is still given, since at the current version it reaches only the supervisor's own team", async () => {
    await expectRefused(OUT_OF_REACH, "direct");
  });
});

describe("a send between two positions drained by an apply that removed the role they shared", () => {
  it("goes through as an inform, judged at the sender's last version alone, where each supervises the other", async () => {
    const { world, count } = await given(PEERS_ROLE_REMOVED);
    const result = await world.send(send(PEERS_ROLE_REMOVED, "supervisor", "inform"), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [message] = (await world.log()).slice(count);
    expect(message).toMatchObject({
      type: "MessageStored",
      payload: {
        stamp: { topologyVersion: 1, membership: { team: "pay/cards", role: "pair" }, grantKind: "message" },
      },
    });
    expect(world.notices()).toEqual([idOf(PEERS_ROLE_REMOVED.drains)]);
  });

  it("is position_draining as a directive, which a draining session never sends", async () => {
    await expectRefused(PEERS_ROLE_REMOVED, "direct");
  });

  it("is position_draining as an inform to a draining position that is not the sender's supervisor, and stores nothing", async () => {
    // The dev holds no grant to direct, so it supervises neither pair.
    const { world, count } = await given(PEERS_ROLE_REMOVED);
    const result = await world.send(
      {
        ...send(PEERS_ROLE_REMOVED, "supervisor", "inform"),
        to: { kind: "position", position: idOf("pay/cards/dev") },
      },
      sendingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    expect(await world.log()).toHaveLength(count);
    expect(await world.bodies()).toEqual([]);
    expect(world.notices()).toEqual([]);
  });
});
