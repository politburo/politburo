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
import { olderMigrations } from "../../test-support/older-migrations.ts";
import { command, GIVEN_AT, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent, StoredEvent } from "../event/event.ts";
import type {
  CharterHandedOver,
  PositionAskLapsed,
  PositionCreated,
  PositionDrainApplied,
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
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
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
    v: 2,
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
      origin: { kind: "apply" },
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

/**
 * The PositionDrainApplied an apply at `topologyVersion` would have recorded for `id` bound at `generation`, with the
 * drain's last instant where the apply gave it a limit.
 */
function drained(id: string, topologyVersion: number, generation: number, drainEndsBy?: number): PositionDrainApplied {
  return {
    type: "PositionDrainApplied",
    v: 2,
    stream: { kind: "position", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(900 + topologyVersion)),
    commandId: command(`drain-${topologyVersion}`),
    payload: {
      topologyVersion,
      generation,
      ...(drainEndsBy === undefined ? {} : { drainEndsBy: made(instant(drainEndsBy)) }),
    },
  };
}

/** A binding of `id` as report-in would have recorded it with the position at `charterVersion`. */
function boundAt(id: string, generation: number, charterVersion: number): SessionBound {
  const event = bound(id, generation);
  return { ...event, payload: { ...event.payload, charterVersion } };
}

/** The lapse recorded for `id`'s binding `generation`, which had asked at `askedAt`, or never where absent. */
function lapsed(id: string, generation: number, askedAt?: number): PositionAskLapsed {
  return {
    type: "PositionAskLapsed",
    v: 1,
    stream: { kind: "position", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: GIVEN_AT,
    commandId: command("lapse"),
    payload: {
      generation,
      ...(askedAt === undefined ? {} : { askedAt: made(instant(askedAt)) }),
      present: false,
      unread: 1,
      unreadSince: made(instant(1_000)),
      unattendedSince: made(instant(2_000)),
      gap: UNREAD_GAP,
      tellAfter: TELL_AFTER,
    },
  } as const satisfies PositionAskLapsed;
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
          topologyVersion: 1,
        },
        {
          cursor: await cursorOf(WORKER),
          position: WORKER,
          topology: BUILD,
          key: "payments/worker",
          team: "payments",
          role: "worker",
          topologyVersion: 1,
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
 * mix, and lapses of the binding there is, all later in the log than every creation; a binding and a handover
 * record the version their position is at, and a handover drawn before any
 * binding is an apply instead, since the fold refuses one. A position never
 * bound may be retired last, at the version after its own; one bound may
 * drain at that version instead, and then have its drain ended.
 */
const positions = fc
  .uniqueArray(
    fc.tuple(
      fc.stringMatching(/^[a-z0-9]{1,6}$/),
      fc.boolean(),
      fc.integer({ min: 1, max: 3 }),
      fc.array(fc.constantFrom("bind" as const, "apply" as const, "handOver" as const, "lapse" as const), {
        maxLength: 8,
      }),
      fc.boolean(),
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
    const later = drawn.flatMap(([id, , , steps, retire, endDrain]) => {
      let generation = 0;
      let version = 1;
      const events = steps.map((step, index): StoredEvent => {
        sequence += 1;
        // A lapse is recorded for the binding there is, and alternately with and without an ask kept.
        const event =
          step === "bind"
            ? boundAt(id, ++generation, version)
            : step === "handOver" && generation > 0
              ? handedOver(id, generation, version)
              : step === "lapse" && generation > 0
                ? lapsed(id, generation, index % 2 === 0 ? 3_000 + index : undefined)
                : versionApplied(id, ++version);
        return { ...event, streamVersion: index + 2, sequence, recordedAt: event.occurredAt };
      });
      // A position that ends is retired if it was never bound, and drains if it was, which may then end in its
      // retirement at the drain's version; nothing follows either.
      if (!retire) return events;
      sequence += 1;
      // Every other drain is given a limit, so both kinds are drawn.
      const limit = version % 2 === 0 ? { drainEndsBy: 5_000 + version } : {};
      const event = generation > 0 ? drained(id, version + 1, generation, limit.drainEndsBy) : retired(id, version + 1);
      const ended = [...events, { ...event, streamVersion: steps.length + 2, sequence, recordedAt: event.occurredAt }];
      if (generation === 0 || !endDrain) return ended;
      sequence += 1;
      const end = retired(id, version + 1);
      return [...ended, { ...end, streamVersion: steps.length + 3, sequence, recordedAt: end.occurredAt }];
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
 * their count, at the version its last `PositionVersionApplied` names or the
 * first, draining since its drain's `recordedAt` if it has one, and with
 * the last lapse recorded after its last binding, if any; a
 * position whose drain ended is listed with the version it retired in, and
 * no session or drain. No two positions drawn share a key.
 */
function expected(events: readonly StoredEvent[]): readonly PositionListPage[] {
  const drainedIds = new Set(
    events.filter((event) => event.type === "PositionDrainApplied").map((each) => each.stream.id),
  );
  const retiredIn = new Map(
    events.flatMap((event) =>
      event.type === "PositionRetired" && typeof event.payload.topologyVersion === "number"
        ? [[event.stream.id, event.payload.topologyVersion] as const]
        : [],
    ),
  );
  return TOPOLOGIES.map((topology) => {
    const entries = events
      .filter((event) => event.type === "PositionCreated" && event.payload.topology === topology)
      .filter((event) => !retiredIn.has(event.stream.id) || drainedIds.has(event.stream.id))
      .sort((a, b) => a.sequence - b.sequence)
      .map((event): PositionListEntry => {
        const generation = events.filter(
          (each) => each.type === "SessionBound" && each.stream.id === event.stream.id,
        ).length;
        const { payload } = positionCreated(event.stream.id, topology);
        const own = events.filter((each) => each.stream.id === event.stream.id);
        const versions = own.flatMap((each) =>
          each.type === "PositionVersionApplied" && typeof each.payload.topologyVersion === "number"
            ? [each.payload.topologyVersion]
            : [],
        );
        const drain = own.find((each) => each.type === "PositionDrainApplied");
        // The last lapse recorded after the last binding, which a new binding ends.
        const lastBinding = own.findLastIndex((each) => each.type === "SessionBound");
        const lapse = own.slice(lastBinding + 1).findLast((each) => each.type === "PositionAskLapsed");
        const lapseAskedAt = lapse?.payload.askedAt;
        const retiredVersion = retiredIn.get(event.stream.id);
        if (retiredVersion !== undefined)
          return {
            cursor: event.sequence,
            position: made(positionId(event.stream.id)),
            topology,
            key: payload.key,
            team: payload.team,
            role: payload.role,
            topologyVersion: versions.at(-1) ?? 1,
            retiredIn: retiredVersion,
          };
        return {
          cursor: event.sequence,
          position: made(positionId(event.stream.id)),
          topology,
          key: payload.key,
          team: payload.team,
          role: payload.role,
          ...(generation === 0 ? {} : { generation }),
          topologyVersion: versions.at(-1) ?? 1,
          ...(drain === undefined ? {} : { drainingSince: drain.recordedAt }),
          ...(drain === undefined || typeof drain.payload.drainEndsBy !== "number"
            ? {}
            : { drainEndsBy: made(instant(drain.payload.drainEndsBy)) }),
          ...(lapse === undefined
            ? {}
            : {
                lapse: {
                  generation,
                  ...(typeof lapseAskedAt === "number" ? { askedAt: made(instant(lapseAskedAt)) } : {}),
                },
              }),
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
    ).toEqual([{ projector: "position_list", version: 6, rebuilt_at: GIVEN_AT }]);
  });

  it("is done when the workspace is opened over a list built at version 1, whose rows hold no version and no drain", async () => {
    await givenProjected(bound(WORKER, 1), drained(WORKER, 2, 1));
    const before = await everyTopology();
    // As a workspace deployed before step 12 opens: the table without the step's columns, the step not recorded,
    // and the list at version 1. The next open runs the step, which adds the columns empty, and then rebuilds.
    await world.unopened((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await tx.exec("DROP INDEX inbox_collection", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
        await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
        await tx.exec("DROP TABLE group_positions", []);
        await tx.exec("DROP TABLE position_names", []);
        // Step 27's indexes, the parts of a session's unread mail.
        for (const index of ["inbox_unreceipted", "inbox_receipted"]) await tx.exec(`DROP INDEX ${index}`, []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN topology_version", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN draining_since", []);
        // Step 13's column and index too, which a workspace before step 12 lacks as well.
        await tx.exec("DROP INDEX position_list_by_key", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN retired_in", []);
        // Step 14's table too, the inbox's returns.
        await tx.exec("DROP TABLE inbox_returns", []);
        // Step 15's index, put back as step 6 made it.
        await tx.exec("DROP INDEX inbox_open", []);
        await tx.exec(
          "CREATE INDEX inbox_outstanding ON inbox (mailbox, sequence) WHERE state <> 'processing_acked'",
          [],
        );
        // Step 16's column too, the session's link.
        await tx.exec("ALTER TABLE last_heard DROP COLUMN link", []);
        await tx.exec("DROP TABLE due", []);
        // Step 18's column too, the drain's last instant.
        await tx.exec("ALTER TABLE position_list DROP COLUMN drain_ends_by", []);
        // Step 19's index and columns too, the sender's.
        await tx.exec("DROP INDEX inbox_by_sender", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_mailbox", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN sender_generation", []);
        // Step 20's columns.
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_generation", []);
        await tx.exec("ALTER TABLE position_list DROP COLUMN lapse_asked_at", []);
        // Step 21's column, the recipient session's.
        await tx.exec("ALTER TABLE inbox DROP COLUMN recipient_generation", []);
        // Step 22's tables, the counts of sending.
        for (const table of ["send_counts", "send_not_taken", "index_versions"])
          await tx.exec(`DROP TABLE ${table}`, []);
        // Step 23's table, the refusals told at a limit.
        await tx.exec("DROP TABLE send_limit_told", []);
        // Step 24's table, whether the workspace is closed.
        await tx.exec("DROP TABLE workspace_closed", []);
        // Step 25's column and table, the standing invites'.
        await tx.exec("ALTER TABLE position_list DROP COLUMN joined_by", []);
        await tx.exec("DROP TABLE standing_invites", []);
        await tx.exec("DROP TABLE message_others", []);
        await olderMigrations(tx, 12);
        await tx.exec("UPDATE projector_versions SET version = 1 WHERE projector = 'position_list'", []);
      }),
    );

    expect(await everyTopology()).toEqual(before);
    // The five steps this list's columns came in, so a later step's row does not change the answer.
    expect(await world.query("SELECT step FROM schema_migrations WHERE step IN (12, 13, 18, 20, 25)")).toEqual([
      { step: 12 },
      { step: 13 },
      { step: 18 },
      { step: 20 },
      { step: 25 },
    ]);
    expect(await world.query("SELECT version FROM projector_versions WHERE projector = 'position_list'")).toEqual([
      { version: 6 },
    ]);
    const entries = before.flatMap((page) => page.entries);
    expect(entries.find((each) => each.position === WORKER)).toMatchObject({
      topologyVersion: 1,
      drainingSince: GIVEN_AT,
    });
    expect(entries.find((each) => each.position === LEAD)).toMatchObject({ topologyVersion: 2 });
  });
});

describe("a retirement given to the position list", () => {
  it("drops the retired position's row and keeps the others", async () => {
    await givenProjected(created(LEAD, "lead"), created(WORKER, "worker"), retired(WORKER, 2));

    expect(ids(await read(BUILD))).toEqual([LEAD]);
  });
});

describe("a drain's end given to the position list", () => {
  const LATER = "position-3";

  it("keeps the position's row with the version it retired in, and no session or drain", async () => {
    await givenProjected(created(LEAD, "lead"), created(WORKER, "worker"), bound(WORKER, 1), drained(WORKER, 2, 1));
    await world.given(retired(WORKER, 2));
    await rebuildOnNextOpen();

    const worker = (await read(BUILD)).entries.find((entry) => entry.position === WORKER);

    expect(worker).toEqual({
      cursor: await cursorOf(WORKER),
      position: WORKER,
      topology: BUILD,
      key: "payments/worker",
      team: "payments",
      role: "worker",
      topologyVersion: 1,
      retiredIn: 2,
    });
  });

  it("leaves the row out once a position not retired holds its key in the topology", async () => {
    await givenProjected(
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      bound(WORKER, 1),
      drained(WORKER, 2, 1),
      retired(WORKER, 2),
      created(LATER, "worker"),
    );

    expect(ids(await read(BUILD))).toEqual([LEAD, LATER]);
  });

  it("lists only the last of two positions of one key whose drains ended", async () => {
    await givenProjected(
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      bound(WORKER, 1),
      drained(WORKER, 2, 1),
      retired(WORKER, 2),
      created(LATER, "worker"),
      bound(LATER, 1),
      drained(LATER, 4, 1),
      retired(LATER, 4),
    );

    expect((await read(BUILD)).entries.map((each) => [each.position, each.retiredIn])).toEqual([
      [LEAD, undefined],
      [LATER, 4],
    ]);
  });

  // The owners asked that the later position's retirement keep the earlier
  // row out too, since that key's last position is the later one. An apply's
  // retirement of a position with no session leaves no row to tell it by, so
  // the list shows the last row it keeps (23 Dec 2026, #281).
  it("shows the row again once the later position of its key is retired with no session, which leaves no row", async () => {
    await givenProjected(
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      bound(WORKER, 1),
      drained(WORKER, 2, 1),
      retired(WORKER, 2),
      created(LATER, "worker"),
      retired(LATER, 3),
    );

    expect(ids(await read(BUILD))).toEqual([LEAD, WORKER]);
  });

  it("leaves the row in while the position holding its key is in another topology", async () => {
    await givenProjected(
      created(WORKER, "worker"),
      bound(WORKER, 1),
      drained(WORKER, 2, 1),
      retired(WORKER, 2),
      created(LATER, "worker", "prod"),
    );

    expect(ids(await read(BUILD))).toEqual([WORKER]);
    expect(ids(await read(PROD))).toEqual([LATER]);
  });

  it("gives the same rows whether the later position's creation or the drain's end is projected first", async () => {
    await world.given(
      created(WORKER, "worker"),
      bound(WORKER, 1),
      drained(WORKER, 2, 1),
      retired(WORKER, 2),
      created(LATER, "worker"),
    );
    const log = await world.log();
    const laterCreated = log.filter((event) => event.stream.id === LATER);
    const ending = log.filter((event) => event.stream.id === WORKER);
    const [workerCreated, ...afterCreation] = ending;
    if (workerCreated === undefined) throw new Error("No creation given");

    const pages = await world.inTransaction(async (core, tx) => {
      const each: PositionListPage[] = [];
      for (const events of [
        [...ending, ...laterCreated],
        [workerCreated, ...laterCreated, ...afterCreation],
      ]) {
        await tx.exec("DELETE FROM position_list", []);
        await core.projectEvents(tx, { projectors: [core.positionListProjector], events });
        each.push(await core.readPositionList(tx, { topology: BUILD, after: 0, limit: 100 }));
      }
      return each;
    });

    expect(pages.map(ids)).toEqual([[LATER], [LATER]]);
  });

  it("pages across rows of a key's earlier drains, which it leaves out, to the rows it gives", async () => {
    const ends = (id: string, role: "lead" | "worker", version: number) => [
      created(id, role),
      bound(id, 1),
      drained(id, version, 1),
      retired(id, version),
    ];
    await givenProjected(
      ...ends("position-10", "lead", 2),
      created(LEAD, "lead"),
      ...ends("position-11", "worker", 2),
      ...ends("position-12", "worker", 3),
      ...ends(WORKER, "worker", 4),
    );

    const first = await read(BUILD, 0, 1);
    const second = await read(BUILD, first.next, 1);

    expect([ids(first), first.next, first.more]).toEqual([[LEAD], await cursorOf(LEAD), true]);
    expect([ids(second), second.next, second.more]).toEqual([[WORKER], await cursorOf(WORKER), false]);
  });

  // A key's last row is always given, so rows left out lie only between rows given, never after the last of them.
  it("pages over the rows it gives, so a row left out is never a page's cursor", async () => {
    const ends = (id: string, role: "lead" | "worker") => [
      created(id, role),
      bound(id, 1),
      drained(id, 2, 1),
      retired(id, 2),
    ];
    await givenProjected(
      created(LEAD, "lead"),
      ...ends("position-10", "worker"),
      ...ends("position-11", "worker"),
      created(WORKER, "worker"),
    );

    const first = await read(BUILD, 0, 1);
    const second = await read(BUILD, first.next, 1);

    expect([ids(first), first.more]).toEqual([[LEAD], true]);
    expect(first.next).toBe(await cursorOf(LEAD));
    expect([ids(second), second.next, second.more]).toEqual([[WORKER], await cursorOf(WORKER), false]);
  });
});

describe("a drain given to the position list", () => {
  it("shows the position as draining since the drain was recorded, at the version it last held, still bound", async () => {
    await givenProjected(
      created(LEAD, "lead"),
      created(WORKER, "worker"),
      bound(WORKER, 1),
      versionApplied(WORKER, 2),
      drained(WORKER, 3, 1),
    );

    const [lead, worker] = (await read(BUILD)).entries;

    expect(worker).toMatchObject({ position: WORKER, generation: 1, topologyVersion: 2, drainingSince: GIVEN_AT });
    expect(lead).toMatchObject({ position: LEAD, topologyVersion: 1 });
    expect(lead === undefined || Object.hasOwn(lead, "drainingSince")).toBe(false);
    expect(worker === undefined || Object.hasOwn(worker, "drainEndsBy")).toBe(false);
  });

  it("shows the drain's last instant where the apply gave it a limit", async () => {
    await givenProjected(created(WORKER, "worker"), bound(WORKER, 1), drained(WORKER, 2, 1, 70_000));

    const [worker] = (await read(BUILD)).entries;

    expect(worker).toMatchObject({ position: WORKER, drainingSince: GIVEN_AT, drainEndsBy: 70_000 });
  });

  it("keeps no last instant once the drain ends", async () => {
    await givenProjected(created(WORKER, "worker"), bound(WORKER, 1), drained(WORKER, 2, 1, 70_000));
    await world.given(retired(WORKER, 2));
    await rebuildOnNextOpen();

    const [worker] = (await read(BUILD)).entries;

    expect(worker).toMatchObject({ position: WORKER, retiredIn: 2 });
    expect(worker === undefined || Object.hasOwn(worker, "drainEndsBy")).toBe(false);
  });
});

describe("a row the projector did not write", () => {
  async function insert(row: readonly SqlValue[]): Promise<void> {
    await world.exec(
      "INSERT INTO position_list (sequence, position_id, topology, key, team, role, generation, topology_version, draining_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      row,
    );
  }

  it.each([
    ["a generation of 0", [1, "p", "build", "payments/worker", "payments", "worker", 0, 1, null]],
    ["a position id that is not one", [1, "bad id", "build", "payments/worker", "payments", "worker", null, 1, null]],
    ["a key that is not one", [1, "p", "build", "payments//worker", "payments", "worker", null, 1, null]],
    [
      "no version, as the step left a row before its rebuild",
      [1, "p", "build", "payments/worker", "payments", "worker", null, null, null],
    ],
    ["a drain's time that is not an integer", [1, "p", "build", "payments/worker", "payments", "worker", 1, 1, 1.5]],
  ] as const)("throws when read with %s", async (_name, row) => {
    await insert(row);

    await expect(read(BUILD)).rejects.toThrow(/position list row does not parse/);
  });
});
