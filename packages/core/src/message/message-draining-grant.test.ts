import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

// Given a topology whose second version both takes away the lead's grant to
// direct and drops the worker's key, so the worker drains while the lead keeps
// its key, when SendMessage sends to the worker, then only a supervisor at the
// version the worker last held that still holds a `direct` grant reaching it
// at the topology's current version gets through: a grant taken away is gone
// at once. As in `message-draining.test.ts`, the apply is given as the events
// it would record, and the topology is loaded to show the log is one an apply
// could have written.

const BUILD = made(topologyName("build"));

/**
 * The team `cards`: a lead, a chief that may direct its team, a deputy, and,
 * at version 1, a worker. Version 1 gives the lead the built-in role, whose
 * grant to direct reaches the worker, and a deputy that may only message its
 * team; version 2 declares a lead that may only message its subtree and a
 * deputy that may direct its team, and holds no worker.
 */
function document(version: 1 | 2) {
  const chief = { grants: [{ may: "direct", over: "team" }] };
  const normalised = normaliseTopology({
    topology: "build",
    roles:
      version === 1
        ? { chief, deputy: { grants: [{ may: "message", over: "team" }] } }
        : {
            chief,
            deputy: { grants: [{ may: "direct", over: "team" }] },
            lead: { grants: [{ may: "message", over: "subtree" }] },
          },
    teams: {
      cards: {
        lead: { role: "lead" },
        chief: { role: "chief" },
        deputy: { role: "deputy" },
        ...(version === 1 ? { worker: { role: "worker" } } : {}),
      },
    },
  });
  if (!normalised.ok) throw new Error("The given topology does not normalise");
  return normalised.value;
}

const IDS: Readonly<Record<string, string>> = {
  "cards/lead": "position-1",
  "cards/chief": "position-2",
  "cards/deputy": "position-3",
  "cards/worker": "position-4",
};
/** Keeps its key, and loses its grant to direct the worker at version 2. */
const LEAD = id("cards/lead");
/** Keeps its key and its grant to direct its team. */
const CHIEF = id("cards/chief");
/** Gains a grant to direct its team at version 2 alone. */
const DEPUTY = id("cards/deputy");
/** Drains at version 2, so last held version 1. */
const DRAINING = id("cards/worker");

function id(key: string): PositionId {
  const found = IDS[key];
  if (found === undefined) throw new Error(`No position ${key}`);
  return made(positionId(found));
}

const keyed = (key: string): PositionKey => made(parsePositionKey(key));

function entry(key: string): { readonly key: PositionKey; readonly id: PositionId } {
  return { key: keyed(key), id: id(key) };
}

function applied(version: 1 | 2): TopologyApplied {
  const at = document(version);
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
      retired: version === 1 ? [] : [entry("cards/worker")],
      terminated: [],
      appliedBy: { kind: "person", id: "ada" },
    },
  };
}

function created(key: string): PositionCreated {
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
      role: made(roleName(key.split("/")[1] ?? "")),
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

let world: MessageWorld;
beforeEach(async () => {
  world = messageWorld();
  await world.given(
    applied(1),
    ...Object.keys(IDS).map(created),
    firstOwnerBound("ada"),
    bound(LEAD, 1),
    bound(CHIEF, 1),
    bound(DEPUTY, 1),
    bound(DRAINING, 1),
    applied(2),
    onPosition(LEAD, "PositionVersionApplied", { topologyVersion: 2 }),
    onPosition(CHIEF, "PositionVersionApplied", { topologyVersion: 2 }),
    onPosition(DEPUTY, "PositionVersionApplied", { topologyVersion: 2 }),
    onPosition(DRAINING, "PositionDrainApplied", { topologyVersion: 2, generation: 1 }),
  );
});
afterEach(() => world.dispose());

/** How many events the world is given before each test. */
const GIVEN = 15;

function send(from: PositionId | "ada", kind: SendMessage["kind"], to: PositionId = DRAINING): SendMessage {
  return {
    commandId: command("send"),
    topology: BUILD,
    sender: from === "ada" ? { kind: "person", person: "ada" } : { kind: "position", position: from, generation: 1 },
    to: { kind: "position", position: to },
    kind,
    body: "Hand over what you hold.",
  };
}

async function expectNothingStored(): Promise<void> {
  expect(await world.log()).toHaveLength(GIVEN);
  expect(await world.bodies()).toEqual([]);
  expect(world.notices()).toEqual([]);
}

it("is given a log an apply could have written: the lead directs the worker at version 1, and at version 2 holds no grant to direct and the worker's key is gone", async () => {
  expect(await world.log()).toHaveLength(GIVEN);
  const { model } = await world.loadTopology(BUILD);
  const leadDirects = (version: number) =>
    model
      .at(version)
      ?.grants.some(
        (grant) => grant.kind === "direct" && grant.holder.role === "lead" && grant.holder.team === "cards",
      );

  expect(model.state.status === "applied" && model.state.version).toBe(2);
  expect(model.at(1)?.positions.map((each) => each.key)).toContain("cards/worker");
  expect(model.at(2)?.positions.map((each) => each.key)).not.toContain("cards/worker");
  expect(leadDirects(1)).toBe(true);
  expect(leadDirects(2)).toBe(false);
});

describe("a send to a draining position from a supervisor at the version it last held", () => {
  it("is position_draining directing it when the apply that drained it took the supervisor's grant away, and stores nothing", async () => {
    const result = await world.send(send(LEAD, "direct"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });

  it("is position_draining informing it when that grant is gone, as directing it is", async () => {
    const result = await world.send(send(LEAD, "inform"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });

  it("goes through from a supervisor whose grant to direct still reaches it at the current version, judged at the version it last held", async () => {
    const result = await world.send(send(CHIEF, "direct"), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [message] = (await world.log()).slice(GIVEN);
    expect(message).toMatchObject({
      type: "MessageStored",
      payload: {
        stamp: {
          actedAs: "position",
          topologyVersion: 1,
          membership: { team: "cards", role: "chief" },
          grantKind: "direct",
        },
      },
    });
    expect(world.notices()).toEqual([DRAINING]);
  });

  it("goes through from an owner, whose built-in grant to direct reaches it at both versions", async () => {
    const result = await world.send(send("ada", "direct"), sendingAt(5_000));

    expect(result.ok).toBe(true);
  });
});

describe("a send to a draining position from a party that supervises it at the current version alone", () => {
  it("is position_draining, since a grant given after the drain began never reached the position at the version it last held", async () => {
    const result = await world.send(send(DEPUTY, "direct"), sendingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_draining" } });
    await expectNothingStored();
  });
});

describe("a send from a draining position", () => {
  it("goes through informing a supervisor whose grant to direct it the apply that drained it took away, judged at the version it last held", async () => {
    // Telling a supervisor what is unfinished directs no one, so this direction reads the last version alone.
    const result = await world.send(send(DRAINING, "inform", LEAD), sendingAt(5_000));

    expect(result.ok).toBe(true);
    const [message] = (await world.log()).slice(GIVEN);
    expect(message).toMatchObject({
      type: "MessageStored",
      payload: {
        stamp: {
          actedAs: "position",
          topologyVersion: 1,
          membership: { team: "cards", role: "worker" },
          grantKind: "message",
        },
      },
    });
    expect(world.notices()).toEqual([LEAD]);
  });
});
