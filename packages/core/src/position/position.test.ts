import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  at,
  command,
  made,
  noNewIds,
  type TopologyWorld,
  topologyWorld,
} from "../../test-support/topology/topology-world.ts";
import type { CommandId } from "../event/event.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { ApplyTopology } from "../topology/topology.ts";
import { parsePositionKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { type CreatePosition, Position, type PositionCreated, type PositionCreatedPayload } from "./position.ts";

// Given events, when ApplyTopology, then the positions it creates: the
// topology decides the apply, and each position decides its own creation.

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

const BUILD = made(topologyName("build"));

const DOCUMENT = {
  topology: "build",
  teams: {
    payments: {
      workers: { role: "worker", count: 2 },
      lead: { role: "lead" },
      teams: { api: { reviewer: { role: "worker" } } },
    },
  },
};

// Each position of the document, in key order, with the id `at` gives it.
const POSITIONS = [
  { id: "position-1", key: "payments/api/reviewer", team: "payments/api", role: "worker" },
  { id: "position-2", key: "payments/lead", team: "payments", role: "lead" },
  { id: "position-3", key: "payments/workers-1", team: "payments", role: "worker" },
  { id: "position-4", key: "payments/workers-2", team: "payments", role: "worker" },
] as const;

function apply(overrides: Partial<ApplyTopology> = {}): ApplyTopology {
  return {
    commandId: command("apply"),
    topology: BUILD,
    baseVersion: 0,
    document: DOCUMENT,
    appliedBy: { kind: "person", id: "ada" },
    ...overrides,
  };
}

function id(value: string): PositionId {
  return made(positionId(value));
}

/** A PositionCreated as an earlier apply would have recorded it, with its payload open to change. */
function created(
  position: string,
  payload: Partial<PositionCreatedPayload> = {},
  commandId: CommandId = command("earlier"),
): PositionCreated {
  return {
    type: "PositionCreated",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId,
    payload: {
      topology: BUILD,
      topologyVersion: 1,
      key: made(parsePositionKey("payments/lead")),
      team: made(parseTeamPath("payments")),
      role: made(roleName("lead")),
      ...payload,
    },
  };
}

describe("a position no apply has named", () => {
  it("loads as absent at stream version 0", async () => {
    const loaded = await world.loadPosition(id("position-1"));

    expect(loaded.model.state).toEqual({ status: "absent" });
    expect(loaded.version).toBe(0);
  });
});

describe("applying a topology creates its positions", () => {
  it("appends one PositionCreated per position after TopologyApplied, in key order, in the apply's command", async () => {
    const result = await world.when(apply(), at(5_000));

    expect(result.ok && result.value.slice(1)).toEqual(
      POSITIONS.map(({ id: position, key, team, role }, index) => ({
        type: "PositionCreated",
        v: 1,
        stream: { kind: "position", id: position },
        streamVersion: 1,
        sequence: index + 2,
        assertedBy: { kind: "control_plane" },
        occurredAt: 5_000,
        recordedAt: 5_000,
        commandId: "apply",
        payload: { topology: "build", topologyVersion: 1, key, team, role },
      })),
    );
  });

  it("leaves each position loadable as created, with the topology, version, key, team and role", async () => {
    await world.when(apply(), at(5_000));

    for (const { id: position, key, team, role } of POSITIONS) {
      const loaded = await world.loadPosition(id(position));
      expect(loaded.model.state).toEqual({
        status: "created",
        topology: "build",
        topologyVersion: 1,
        key,
        team,
        role,
      });
      expect(loaded.version).toBe(1);
    }
  });

  it("creates a position whose key runs past the id's length limit", async () => {
    const name = "w".repeat(ID_MAX_LENGTH);
    const document = { topology: "build", teams: { payments: { [name]: { role: "worker", count: 10 } } } };

    await world.when(apply({ document }), at(5_000));

    // Keys sort by code units, so `-10` comes second and `-9` last.
    const { state } = (await world.loadPosition(id("position-10"))).model;
    expect(state.status === "created" && state.key).toBe(`payments/${name}-9`);
  });

  it("creates none when the apply is refused", async () => {
    const document = { topology: "build", teams: { payments: { lead: { role: "boss" } } } };

    const result = await world.when(apply({ document }), noNewIds(5_000));

    expect(result.ok).toBe(false);
    expect(await world.log()).toEqual([]);
  });

  it("creates nothing twice when the apply is retried", async () => {
    const first = await world.when(apply(), at(5_000));

    const again = await world.when(apply(), noNewIds(6_000));

    expect(again).toEqual(first);
    expect((await world.log()).filter((event) => event.type === "PositionCreated")).toHaveLength(POSITIONS.length);
  });

  it("throws, keeping nothing of the apply, when a position's stream is already open", async () => {
    // Only a bug or corruption could give an apply an id whose stream exists:
    // the position refuses, and the whole command rolls back.
    await world.given(created("position-2"));

    await expect(world.when(apply(), at(5_000))).rejects.toThrow(
      /Policy CreatePositions was refused position_already_created on TopologyApplied in topology\/build/,
    );
    expect((await world.log()).map((event) => event.type)).toEqual(["PositionCreated"]);
    expect((await world.load(BUILD)).model.state).toEqual({ status: "not_applied" });
  });
});

describe("deciding a creation", () => {
  const CREATE: CreatePosition = {
    commandId: command("apply"),
    position: id("position-1"),
    topology: BUILD,
    topologyVersion: 1,
    key: made(parsePositionKey("payments/lead")),
    team: made(parseTeamPath("payments")),
    role: made(roleName("lead")),
  };

  it("records only the payload's fields, whatever else the command carries", () => {
    const command = { ...CREATE, name: "lead" };

    const decided = Position.fromEvents([]).create(command, at(5_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { topology: "build", topologyVersion: 1, key: "payments/lead", team: "payments", role: "lead" },
    ]);
  });

  it("throws when it would record an event its own schema refuses, such as topology version 0", () => {
    expect(() => Position.fromEvents([]).create({ ...CREATE, topologyVersion: 0 }, at(5_000))).toThrow(
      /CreatePosition decided an event its own schema refuses/,
    );
  });
});

describe("replaying a position's stream", () => {
  it("throws on a second PositionCreated", async () => {
    await world.given(created("position-1"), created("position-1", {}, command("again")));

    await expect(world.loadPosition(id("position-1"))).rejects.toThrow(
      /PositionCreated cannot follow a position that is created, in position\/position-1 at stream version 2/,
    );
  });

  it("throws on an event its schema refuses: an unknown key, a malformed name, version 0, an unknown version", async () => {
    const event = created("position-1");
    const refused = [
      { ...event, payload: { ...event.payload, name: "lead" } },
      { ...event, payload: { ...event.payload, team: "payments//api" } },
      { ...event, payload: { ...event.payload, role: "not a role" } },
      { ...event, payload: { ...event.payload, topologyVersion: 0 } },
      { ...event, v: 2 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(raw);
        await expect(each.loadPosition(id("position-1"))).rejects.toThrow(
          /Event PositionCreated v[12] in position\/position-1 at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});
