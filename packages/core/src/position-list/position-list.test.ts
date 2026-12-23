import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD,
  bound,
  created,
  LEAD,
  type MessageWorld,
  messageWorld,
  PROD,
  WORKER,
} from "../../test-support/message/message-world.ts";
import { command, GIVEN_AT, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent, StoredEvent } from "../event/event.ts";
import type {
  CharterHandedOver,
  PositionCreated,
  PositionRetired,
  PositionVersionApplied,
  SessionBound,
} from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import type { SqlValue } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import {
  parsePositionKey,
  parseTeamPath,
  roleName,
  type TopologyName,
  topologyName,
} from "../topology-document/topology-names.ts";
import type { PositionListEntry, PositionListPage } from "./position-list.ts";

// Given position events in the log, when the position list is projected,
// rebuilt or read, then the positions each topology lists, page by page.

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

/** Deletes the list's recorded version, so the next call's opening of the workspace rebuilds it from the log. */
async function rebuildOnNextOpen(): Promise<void> {
  await world.unopened((_core, host) =>
    host.storage.transaction((tx) => tx.exec("DELETE FROM projector_versions WHERE projector = 'position_list'", [])),
  );
}

/** Gives events as earlier commands would have appended them, then has the next call rebuild the list from them. */
async function givenProjected(...events: readonly NewEvent[]): Promise<void> {
  await world.given(...events);
  await rebuildOnNextOpen();
}

function read(topology: TopologyName, after = 0, limit = 100): Promise<PositionListPage> {
  return world.inTransaction((core, tx) => core.readPositionList(tx, { topology, after, limit }));
}

const ids = (page: PositionListPage): readonly string[] => page.entries.map((entry) => entry.position);

/** The PositionCreated an apply of `topology` would have recorded for `id`, of role `worker`, at the key `team/worker-<n>`. */
function positionCreated(id: string, topology = "build", team = "payments"): PositionCreated {
  return {
    type: "PositionCreated",
    v: 1,
    stream: { kind: "position", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command(`apply-${topology}`),
    payload: {
      topology: made(topologyName(topology)),
      topologyVersion: 1,
      key: made(parsePositionKey(`${team}/worker-${id}`)),
      team: made(parseTeamPath(team)),
      role: made(roleName("worker")),
    },
  };
}

/** The PositionVersionApplied an apply of a later version would have recorded for `id`. */
function versionApplied(id: string, topologyVersion: number): PositionVersionApplied {
  return {
    type: "PositionVersionApplied",
    v: 1,
    stream: { kind: "position", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(700 + topologyVersion)),
    commandId: command(`reapply-${topologyVersion}`),
    payload: { topologyVersion },
  };
}

/** The CharterHandedOver a handover to `id`'s session of `generation` would have recorded at `charterVersion`. */
function handedOver(id: string, generation: number, charterVersion: number): CharterHandedOver {
  return {
    type: "CharterHandedOver",
    v: 1,
    stream: { kind: "position", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(900 + charterVersion)),
    commandId: command(`charter-${generation}-${charterVersion}`),
    payload: { generation, charterVersion },
  };
}

/** The PositionRetired an apply at `topologyVersion` would have recorded for `id`. */
function retired(id: string, topologyVersion: number): PositionRetired {
  return {
    type: "PositionRetired",
    v: 1,
    stream: { kind: "position", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800 + topologyVersion)),
    commandId: command(`retire-${topologyVersion}`),
    payload: { topologyVersion },
  };
}

/** A binding of `id` as report-in would have recorded it with the position at `charterVersion`. */
function boundAt(id: string, generation: number, charterVersion: number): SessionBound {
  const event = bound(id, generation);
  return { ...event, payload: { ...event.payload, charterVersion } };
}

/** The sequence number the log gave a position's PositionCreated. */
async function cursorOf(id: string): Promise<number> {
  const event = (await world.log()).find((each) => each.type === "PositionCreated" && each.stream.id === id);
  if (event === undefined) throw new Error(`No PositionCreated for ${id}`);
  return event.sequence;
}

describe("a position in its topology's list", () => {
  it("is listed with what its creation named, and no generation while no session is bound", async () => {
    await givenProjected(created(LEAD, "lead"), created(WORKER, "worker"));

    const page = await read(BUILD);

    expect(page).toEqual({
      entries: [
        {
          cursor: await cursorOf(LEAD),
          position: LEAD,
          topology: BUILD,
          key: "payments/lead",
          team: "payments",
          role: "lead",
        },
        {
          cursor: await cursorOf(WORKER),
          position: WORKER,
          topology: BUILD,
          key: "payments/worker",
          team: "payments",
          role: "worker",
        },
      ],
      next: await cursorOf(WORKER),
      more: false,
    });
    expect(page.entries.some((entry) => Object.hasOwn(entry, "generation"))).toBe(false);
  });

  it("holds the generation of its latest binding", async () => {
    await givenProjected(
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      bound(LEAD, 1),
      bound(WORKER, 1),
      bound(LEAD, 2),
    );

    expect((await read(BUILD)).entries.map((entry) => entry.generation)).toEqual([2, 1]);
  });

  it("is in its own topology's list and no other", async () => {
    await givenProjected(created(LEAD, "lead"), created("position-9", "lead", "prod"), created(WORKER, "worker"));

    expect(ids(await read(BUILD))).toEqual([LEAD, WORKER]);
    expect(ids(await read(PROD))).toEqual(["position-9"]);
    expect(await read(made(topologyName("never")))).toEqual({ entries: [], next: 0, more: false });
  });
});

describe("a page of a topology's list", () => {
  it("lists the positions after the cursor given, and an empty page keeps the cursor", async () => {
    await givenProjected(created(LEAD, "lead"), created(WORKER, "worker"));
    const lead = await cursorOf(LEAD);
    const last = await cursorOf(WORKER);

    expect(ids(await read(BUILD, lead))).toEqual([WORKER]);
    expect(await read(BUILD, last)).toEqual({ entries: [], next: last, more: false });
  });

  describe(`with 101 positions in the topology`, () => {
    beforeEach(async () => {
      await givenProjected(...Array.from({ length: 101 }, (_, index) => positionCreated(`p${index + 1}`)));
    });

    it("holds at most 100 and says more follow, and the next page holds the 101st", async () => {
      const first = await read(BUILD);
      expect(first.entries).toHaveLength(100);
      expect(first.more).toBe(true);
      expect(first.next).toBe(await cursorOf("p100"));

      const second = await read(BUILD, first.next);
      expect(ids(second)).toEqual(["p101"]);
      expect(second.more).toBe(false);
    });

    it("says no more follow a page that ends at the last position, whatever its length", async () => {
      expect((await read(BUILD, await cursorOf("p1"))).more).toBe(false);
      expect((await read(BUILD, 0, 1)).more).toBe(true);
      expect((await read(BUILD, await cursorOf("p100"), 1)).more).toBe(false);
    });
  });

  it.each([
    ["a cursor of -1", -1, 100],
    ["a cursor that is not an integer", 1.5, 100],
    ["a cursor past the largest a number holds exactly", Number.MAX_SAFE_INTEGER + 1, 100],
    ["a limit of 0", 0, 0],
    ["a limit of 101, one past the bound", 0, 101],
  ])("throws for %s", async (_name, after, limit) => {
    await expect(read(BUILD, after, limit)).rejects.toThrow(RangeError);
  });

  it("reads a limit at the bound, and from the largest cursor there is", async () => {
    await givenProjected(created(LEAD, "lead"));

    expect(ids(await read(BUILD, 0, 100))).toEqual([LEAD]);
    expect(await read(BUILD, Number.MAX_SAFE_INTEGER)).toEqual({
      entries: [],
      next: Number.MAX_SAFE_INTEGER,
      more: false,
    });
  });
});

/**
 * Positions with distinct ids, each in one of two topologies, created at
 * increasing sequence numbers with gaps, each then given up to 8 bindings,
 * applies that carry it to a new version and charters handed over, in any
 * mix, all later in the log than every creation; a binding and a handover
 * record the version their position is at, and a handover drawn before any
 * binding is an apply instead, since the fold refuses one. A position never
 * bound may be retired last, at the version after its own.
 */
const positions = fc
  .uniqueArray(
    fc.tuple(
      fc.stringMatching(/^[a-z0-9]{1,6}$/),
      fc.boolean(),
      fc.integer({ min: 1, max: 3 }),
      fc.array(fc.constantFrom("bind" as const, "apply" as const, "handOver" as const), { maxLength: 8 }),
      fc.boolean(),
    ),
    { minLength: 1, maxLength: 15, selector: ([id]) => id },
  )
  .map((drawn) => {
    let sequence = 0;
    const creations = drawn.map(([id, inProd, gap]): StoredEvent => {
      sequence += gap;
      const event = positionCreated(id, inProd ? "prod" : "build");
      return { ...event, streamVersion: 1, sequence, recordedAt: event.occurredAt };
    });
    const later = drawn.flatMap(([id, , , steps, retire]) => {
      let generation = 0;
      let version = 1;
      const events = steps.map((step, index): StoredEvent => {
        sequence += 1;
        const event =
          step === "bind"
            ? boundAt(id, ++generation, version)
            : step === "handOver" && generation > 0
              ? handedOver(id, generation, version)
              : versionApplied(id, ++version);
        return { ...event, streamVersion: index + 2, sequence, recordedAt: event.occurredAt };
      });
      // Only a position never bound is retired, and nothing follows its retirement.
      if (!retire || generation > 0) return events;
      sequence += 1;
      const event = retired(id, version + 1);
      return [...events, { ...event, streamVersion: steps.length + 2, sequence, recordedAt: event.occurredAt }];
    });
    return [...creations, ...later];
  });

/**
 * The events in another order in which each position's own events keep
 * theirs, as a log in another order of its streams' commands would give them:
 * each event takes a drawn key, the keys of one stream are given to its
 * events in their order, and the events are sorted by key.
 */
function interleaved(events: readonly StoredEvent[], keys: readonly number[]): readonly StoredEvent[] {
  const byStream = new Map<string, number[]>();
  events.forEach((event, index) => {
    byStream.set(event.stream.id, [...(byStream.get(event.stream.id) ?? []), keys[index] ?? 0]);
  });
  for (const streamKeys of byStream.values()) streamKeys.sort((a, b) => a - b);
  const taken = new Map<string, number>();
  const keyed = events.map((event, index) => {
    const position = taken.get(event.stream.id) ?? 0;
    taken.set(event.stream.id, position + 1);
    return { event, key: byStream.get(event.stream.id)?.[position] ?? 0, index };
  });
  return keyed.sort((a, b) => a.key - b.key || a.index - b.index).map(({ event }) => event);
}

const TOPOLOGIES: readonly TopologyName[] = [BUILD, PROD];

/**
 * What each topology should list, read from the events alone: its positions
 * by the sequence number of their creation, but those retired, each with as
 * many bindings as it has `SessionBound` events, the last generation being
 * their count.
 */
function expected(events: readonly StoredEvent[]): readonly PositionListPage[] {
  const retiredIds = new Set(events.filter((event) => event.type === "PositionRetired").map((each) => each.stream.id));
  return TOPOLOGIES.map((topology) => {
    const entries = events
      .filter((event) => event.type === "PositionCreated" && event.payload.topology === topology)
      .filter((event) => !retiredIds.has(event.stream.id))
      .sort((a, b) => a.sequence - b.sequence)
      .map((event): PositionListEntry => {
        const generation = events.filter(
          (each) => each.type === "SessionBound" && each.stream.id === event.stream.id,
        ).length;
        const { payload } = positionCreated(event.stream.id, topology);
        return {
          cursor: event.sequence,
          position: made(positionId(event.stream.id)),
          topology,
          key: payload.key,
          team: payload.team,
          role: payload.role,
          ...(generation === 0 ? {} : { generation }),
        };
      });
    return { entries, next: entries.at(-1)?.cursor ?? 0, more: false };
  });
}

describe("the position list's projector", () => {
  it("gives every topology the same answer for the same events in two arrival orders that keep each position's own, the answer the events give", async () => {
    await world.inTransaction(async (core, tx) => {
      async function projectAndRead(events: readonly StoredEvent[]): Promise<readonly PositionListPage[]> {
        await tx.exec("DELETE FROM position_list", []);
        await core.projectEvents(tx, { projectors: [core.positionListProjector], events });
        const pages: PositionListPage[] = [];
        for (const topology of TOPOLOGIES)
          pages.push(await core.readPositionList(tx, { topology, after: 0, limit: 100 }));
        return pages;
      }
      await fc.assert(
        fc.asyncProperty(
          positions.chain((events) => {
            const keys = fc.array(fc.nat(1_000), { minLength: events.length, maxLength: events.length });
            return fc.tuple(fc.constant(events), keys, keys);
          }),
          async ([events, oneOrder, another]) => {
            const first = await projectAndRead(interleaved(events, oneOrder));
            const second = await projectAndRead(interleaved(events, another));
            expect(second).toEqual(first);
            expect(first).toEqual(expected(events));
          },
        ),
      );
    });
  }, 30_000);
});

describe("rebuilding the position list", () => {
  beforeEach(async () => {
    await givenProjected(
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      created("position-9", "lead", "prod"),
      bound(LEAD, 1),
      bound(LEAD, 2),
      versionApplied(LEAD, 2),
      bound("position-9", 1),
    );
  });

  async function everyTopology(): Promise<readonly PositionListPage[]> {
    return [await read(BUILD), await read(PROD)];
  }

  it("gives the same answer over its rows, and after they are deleted", async () => {
    const before = await everyTopology();
    expect(before.map((page) => page.entries.map((entry) => entry.generation))).toEqual([[2, undefined], [1]]);

    await world.exec("DELETE FROM position_list", []);
    expect((await everyTopology()).every((page) => page.entries.length === 0)).toBe(true);

    await world.inTransaction((core, tx) =>
      core.rebuildProjector(tx, { projector: core.positionListProjector, at: made(instant(9_000)) }),
    );
    expect(await everyTopology()).toEqual(before);
  });

  it("is done when the workspace is opened and no version is recorded", async () => {
    const before = await everyTopology();
    await world.exec("DELETE FROM position_list", []);
    await rebuildOnNextOpen();

    expect(await everyTopology()).toEqual(before);
    expect(
      await world.query(
        "SELECT projector, version, rebuilt_at FROM projector_versions WHERE projector = 'position_list'",
      ),
    ).toEqual([{ projector: "position_list", version: 1, rebuilt_at: GIVEN_AT }]);
  });
});

describe("a retirement given to the position list", () => {
  it("drops the retired position's row and keeps the others", async () => {
    await givenProjected(created(LEAD, "lead"), created(WORKER, "worker"), retired(WORKER, 2));

    expect(ids(await read(BUILD))).toEqual([LEAD]);
  });
});

describe("a drain given to the position list", () => {
  it("throws when the list is rebuilt over it, since step 8a does not show a draining position yet", async () => {
    // Nothing writes a drain yet, so it is given and the list rebuilt over it, which is how a projector meets a given
    // event: a projector that passed over it would list the worker as bound.
    await givenProjected(created(LEAD, "lead"), created(WORKER, "worker"), bound(WORKER, 1), {
      type: "PositionDrainApplied",
      v: 1,
      stream: { kind: "position", id: WORKER },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(900)),
      commandId: command("reapply"),
      payload: { topologyVersion: 2, generation: 1 },
    });

    await expect(read(BUILD)).rejects.toThrow(
      `The position list met a drain of position ${WORKER}, which step 8a does not show yet`,
    );
  });
});

describe("a row the projector did not write", () => {
  async function insert(row: readonly SqlValue[]): Promise<void> {
    await world.exec(
      "INSERT INTO position_list (sequence, position_id, topology, key, team, role, generation) VALUES (?, ?, ?, ?, ?, ?, ?)",
      row,
    );
  }

  it.each([
    ["a generation of 0", [1, "p", "build", "payments/worker", "payments", "worker", 0]],
    ["a position id that is not one", [1, "bad id", "build", "payments/worker", "payments", "worker", null]],
    ["a key that is not one", [1, "p", "build", "payments//worker", "payments", "worker", null]],
  ] as const)("throws when read with %s", async (_name, row) => {
    await insert(row);

    await expect(read(BUILD)).rejects.toThrow(/position list row does not parse/);
  });
});
