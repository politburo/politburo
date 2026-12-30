import { afterEach, beforeEach, expect, it } from "vitest";
import { bound, type MessageWorld, messageWorld, sendingAt } from "../../test-support/message/message-world.ts";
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

// Given a topology whose second and third versions each drain positions, so
// that two draining positions last held different versions, when SendMessage
// names two of them, then both drain rules apply, each at its own position's
// version, and the send is judged at the sender's. As in
// `message-draining.test.ts`, the applies are given as the events they would
// record, and the topology is loaded to show the log is one an apply could
// have written.

const BUILD = made(topologyName("build"));

/**
 * The team `cards`: a lead, `pairs`, each of which may direct and message
 * its team, its other pairs included, and `devs`, which may only message it.
 */
function document(counts: { readonly pairs: number; readonly devs: number }) {
  const normalised = normaliseTopology({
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
      cards: {
        lead: { role: "lead" },
        pair: { role: "pair", count: counts.pairs },
        dev: { role: "dev", count: counts.devs },
      },
    },
  });
  if (!normalised.ok) throw new Error("The given topology does not normalise");
  return normalised.value;
}

/** Version 1 holds three pairs and two devs; version 2 drops a pair and a dev; version 3 drops another pair. */
const COUNTS = {
  1: { pairs: 3, devs: 2 },
  2: { pairs: 2, devs: 1 },
  3: { pairs: 1, devs: 1 },
} as const;

/** The keys each version drops, which drain, since a session holds each. */
const DROPPED = { 1: [], 2: ["cards/pair-3", "cards/dev-2"], 3: ["cards/pair-2"] } as const;

const IDS: Readonly<Record<string, string>> = {
  "cards/lead": "position-1",
  "cards/pair-1": "position-2",
  "cards/pair-2": "position-3",
  "cards/pair-3": "position-4",
  "cards/dev-1": "position-5",
  "cards/dev-2": "position-6",
};
/** Drains at version 3, so last held version 2. */
const PAIR_AT_2 = id("cards/pair-2");
/** Drains at version 2, so last held version 1. */
const PAIR_AT_1 = id("cards/pair-3");
/** Drains at version 2, so last held version 1. */
const DEV_AT_1 = id("cards/dev-2");

function id(key: string): PositionId {
  const found = IDS[key];
  if (found === undefined) throw new Error(`No position ${key}`);
  return made(positionId(found));
}

const keyed = (key: string): PositionKey => made(parsePositionKey(key));

function entry(key: string): { readonly key: PositionKey; readonly id: PositionId } {
  return { key: keyed(key), id: id(key) };
}

function applied(version: 1 | 2 | 3): TopologyApplied {
  const at = document(COUNTS[version]);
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
      positions: keys.map((key) => ({ key, id: id(key) })),
      added: version === 1 ? keys : [],
      kept: version === 1 ? [] : keys,
      // In the version before's order of keys, as an apply lists them.
      retired:
        version === 1
          ? []
          : keysBefore(version)
              .filter((key) => drops(version, key))
              .map(entry),
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
}

function created(key: string): PositionCreated {
  const role = key.split("/")[1]?.replace(/-\d+$/, "") ?? "";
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
      team: made(parseTeamPath("cards")),
      role: made(roleName(role)),
      origin: { kind: "apply" },
    },
  };
}

/** What the apply of `version` records on the stream of the position `key`: it keeps the key, or drains it. */
function onPosition(version: 2 | 3, key: string): NewEvent {
  const drains = drops(version, key);
  return {
    type: drains ? "PositionDrainApplied" : "PositionVersionApplied",
    v: 1,
    stream: { kind: "position", id: id(key) },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800 + version)),
    commandId: command(`apply-${version}`),
    payload: drains ? { topologyVersion: version, generation: 1 } : { topologyVersion: version },
  };
}

/** The keys of the version before `version`, in its order of keys. */
function keysBefore(version: 2 | 3): readonly string[] {
  return document(COUNTS[version === 2 ? 1 : 2]).positions.map((each) => each.key);
}

function drops(version: 2 | 3, key: string): boolean {
  return DROPPED[version].some((each) => each === key);
}

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld();
  await world.given(
    applied(1),
    ...Object.keys(IDS).map(created),
    firstOwnerBound("ada"),
    ...Object.values(IDS).map((position) => bound(position, 1)),
    applied(2),
    ...keysBefore(2).map((key) => onPosition(2, key)),
    applied(3),
    ...keysBefore(3).map((key) => onPosition(3, key)),
  );
});
afterEach(() => world.dispose());

/** How many events the world is given before each test. */
const GIVEN = 26;

function send(from: PositionId, to: PositionId, kind: SendMessage["kind"]): SendMessage {
  return {
    commandId: command("send"),
    topology: BUILD,
    sender: { kind: "position", position: from, generation: 1 },
    to: { kind: "position", position: to },
    kind,
    body: "Hand over what you hold.",
  };
}

it("is given a log an apply could have written: the topology at version 3, each draining key last held at the version before the one that dropped it", async () => {
  expect(await world.log()).toHaveLength(GIVEN);
  const { model } = await world.loadTopology(BUILD);
  const keysOf = (version: number) => model.at(version)?.positions.map((each) => each.key);

  expect(model.state.status === "applied" && model.state.version).toBe(3);
  expect(keysOf(1)).toEqual(expect.arrayContaining(["cards/pair-3", "cards/dev-2"]));
  expect(keysOf(2)).toContain("cards/pair-2");
  expect(keysOf(2)).not.toContain("cards/pair-3");
  expect(keysOf(2)).not.toContain("cards/dev-2");
  expect(keysOf(3)).not.toContain("cards/pair-2");
});

it("goes through from a draining position informing a draining supervisor it supervises too, judged at the sender's version", async () => {
  const result = await world.send(send(PAIR_AT_1, PAIR_AT_2, "inform"), sendingAt(5_000));

  expect(result.ok).toBe(true);
  const [message] = (await world.log()).slice(GIVEN);
  expect(message).toMatchObject({
    type: "MessageStored",
    payload: { stamp: { topologyVersion: 1, membership: { team: "cards", role: "pair" }, grantKind: "message" } },
  });
});

it("is judged at the sender's version the other way round too, where the sender last held the later version", async () => {
  const result = await world.send(send(PAIR_AT_2, PAIR_AT_1, "inform"), sendingAt(5_000));

  expect(result.ok).toBe(true);
  const [message] = (await world.log()).slice(GIVEN);
  expect(message).toMatchObject({ type: "MessageStored", payload: { stamp: { topologyVersion: 2 } } });
});

it("is position_draining from a draining position informing a draining supervisor that it does not supervise, and stores nothing", async () => {
  // The sender's rule passes: the pair supervises the dev at version 1, and the dev's grant to message reaches it.
  // The recipient's rule refuses: a dev holds no grant to direct, so it supervises no pair at version 2.
  const result = await world.send(send(DEV_AT_1, PAIR_AT_2, "inform"), sendingAt(5_000));

  expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
  expect(await world.log()).toHaveLength(GIVEN);
  expect(await world.bodies()).toEqual([]);
  expect(world.notices()).toEqual([]);
});
