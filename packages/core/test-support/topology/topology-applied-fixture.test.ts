import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrolmentCodeId } from "../../src/enrolment-code-id/enrolment-code-id.ts";
import type { StoredEvent } from "../../src/event/event.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { duration, instant } from "../../src/time/time.ts";
import { Topology } from "../../src/topology/topology.ts";
import { topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { at, command, made, type TopologyWorld, topologyWorld } from "./topology-world.ts";

// The stored TopologyApplied of each released version. Versions 1 to 3 were
// written by those versions and are only reopened now: version 1 is read
// through its upcasters as a first apply that added every key and retired
// none, version 2 through its own as an apply that retired none, and version 3
// through its own as an apply that terminated none, and version 4 through its
// own as an apply that limited no drain. The document gives every shape a
// document can hold: a team with a parent and one without, a numbered
// position, a declared role beside the built-in ones, and grants with and
// without recipient roles. The payloads of versions 1 to 4 are those of a
// first apply, so `retired` and `terminated` are empty in each fixture as
// read, the older ones through their upcasters, though those older files lack
// the keys their versions did not record.
//
// Version 5's fixture was written by a second apply, which drains under a
// limit the second worker's position a session holds, so it holds
// `drainEndsBy`, the key version 5 adds, beside `kept` and `retired` with
// keys (#297, change 4). It is only reopened now, and loads through its
// upcaster as an apply whose document sets no limits.
//
// Version 6 is what the code writes, and its fixture is written by the same
// second apply, its document now setting limits at its top and in two teams,
// a team at the root and one below it, so the fixture holds `limits` and
// `teamLimits`, the keys version 6 adds to the document, and pins their shape
// (#381, step 3).

const BUILD = made(topologyName("build"));

const DOCUMENT = {
  topology: "build",
  teams: {
    payments: {
      lead: { role: "lead" },
      workers: { role: "worker", count: 2 },
      teams: { api: { reviewer: { role: "reviewer" } } },
    },
  },
  roles: {
    reviewer: {
      grants: [
        { may: "message", over: "team", to: ["lead"] },
        { may: "read_threads", over: "parent" },
      ],
    },
  },
};

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

const FIRST_APPLIED_AT = 1_765_756_800_000;
const APPLIED_AGAIN_AT = FIRST_APPLIED_AT + 120_000;
const DRAIN_LIMIT = 3_600_000;

/** The first apply, as the fixtures of versions 1 to 4 were written, and the one the version 5 fixture's apply follows. */
async function firstApply(): Promise<void> {
  const result = await world.when(
    {
      commandId: command("apply"),
      topology: BUILD,
      baseVersion: 0,
      document: DOCUMENT,
      appliedBy: { kind: "person", id: "ada" },
    },
    at(FIRST_APPLIED_AT),
  );
  // The apply's own event comes first; the positions it creates follow it.
  const [event] = result.ok ? result.value : [];
  if (event?.type !== "TopologyApplied") throw new Error("Expected the apply to record TopologyApplied first");
}

/**
 * The second apply's event: one worker fewer, the position of the one dropped
 * held by a session, drained under a limit, and limits set at the document's
 * top and in two of its teams.
 */
async function writtenByThisVersion(): Promise<StoredEvent> {
  await firstApply();
  const position = made(positionId("position-4"));
  const bound = (await world.loadPosition(position)).model.bind(
    {
      commandId: command("report"),
      position,
      boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId("code-1")) },
    },
    at(FIRST_APPLIED_AT + 60_000),
  );
  if (!bound.ok) throw new Error(`Expected a session bound, got ${bound.error.code}`);
  await world.record(bound.value, made(instant(FIRST_APPLIED_AT + 60_000)));
  const result = await world.when(
    {
      commandId: command("apply-again"),
      topology: BUILD,
      baseVersion: 1,
      document: SHRUNK,
      appliedBy: { kind: "person", id: "ada" },
      drainLimit: made(duration(DRAIN_LIMIT)),
    },
    at(APPLIED_AGAIN_AT),
  );
  if (!result.ok) throw new Error(`Expected the second apply, got ${result.error.code}`);
  const [event] = result.value;
  if (event?.type !== "TopologyApplied") throw new Error("Expected the apply to record TopologyApplied first");
  return event;
}

const KEYS = ["payments/api/reviewer", "payments/lead", "payments/workers-1", "payments/workers-2"];
/**
 * The document applied again: one worker, so the second worker's key is
 * removed, and limits, given out of their order and with a team's last, so
 * the document's own order shows. A `limits` key in a team is the team's
 * limits, never a position.
 */
const SHRUNK = {
  ...DOCUMENT,
  limits: { sender_per_day: "none", pair_per_hour: 60 },
  teams: {
    payments: {
      ...DOCUMENT.teams.payments,
      workers: { role: "worker", count: 1 },
      teams: { api: { reviewer: { role: "reviewer" }, limits: { pair_per_day: 1000 } } },
      limits: { mail_not_taken: 20 },
    },
  },
};
const POSITIONS = KEYS.map((key, index) => ({ key, id: `position-${index + 1}` }));

/** Appends a stored fixture to the world's fresh log, recorded when the fixture says, and gives the log. */
async function reopen(fixture: StoredEvent): Promise<readonly StoredEvent[]> {
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  await world.record([event], recordedAt);
  return world.log();
}

describe("the stored TopologyApplied v1", () => {
  it("reopens: it appends to a fresh log unchanged", async () => {
    const fixture = readEventFixture("TopologyApplied", 1);

    expect(await reopen(fixture)).toEqual([fixture]);
    expect(Object.keys(fixture.payload)).toEqual(["version", "document", "grants", "positions", "appliedBy"]);
  });

  it("loads through its upcasters as a first apply: every key added, in the map's order, none kept and none retired", async () => {
    const fixture = readEventFixture("TopologyApplied", 1);
    await reopen(fixture);

    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...fixture.payload,
      added: KEYS,
      kept: [],
      retired: [],
      terminated: [],
      earlier: [],
    });
    expect(state.status === "applied" && state.positions).toEqual(POSITIONS);
  });
});

describe("the stored TopologyApplied v2", () => {
  it("reopens: it appends to a fresh log unchanged", async () => {
    const fixture = readEventFixture("TopologyApplied", 2);

    expect(await reopen(fixture)).toEqual([fixture]);
    expect(Object.keys(fixture.payload)).toEqual([
      "version",
      "document",
      "grants",
      "positions",
      "added",
      "kept",
      "appliedBy",
    ]);
  });

  it("loads through its upcaster as an apply that retired nothing, its split as it recorded it", async () => {
    const fixture = readEventFixture("TopologyApplied", 2);
    await reopen(fixture);

    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...fixture.payload,
      retired: [],
      terminated: [],
      earlier: [],
    });
    expect(state.status === "applied" && [state.positions, state.added, state.kept]).toEqual([POSITIONS, KEYS, []]);
  });
});

describe("the stored TopologyApplied v3", () => {
  it("reopens: it appends to a fresh log unchanged", async () => {
    const fixture = readEventFixture("TopologyApplied", 3);

    expect(await reopen(fixture)).toEqual([fixture]);
    expect(Object.keys(fixture.payload)).toEqual([
      "version",
      "document",
      "grants",
      "positions",
      "added",
      "kept",
      "retired",
      "appliedBy",
    ]);
  });

  it("loads through its upcaster as an apply that terminated nothing, its split as it recorded it", async () => {
    const fixture = readEventFixture("TopologyApplied", 3);
    await reopen(fixture);

    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...fixture.payload,
      terminated: [],
      earlier: [],
    });
    expect(state.status === "applied" && [state.positions, state.added, state.kept, state.retired]).toEqual([
      POSITIONS,
      KEYS,
      [],
      [],
    ]);
  });
});

describe("the stored TopologyApplied v4", () => {
  it("reopens: it appends to a fresh log unchanged", async () => {
    const fixture = readEventFixture("TopologyApplied", 4);

    expect(await reopen(fixture)).toEqual([fixture]);
    expect(Object.keys(fixture.payload)).toEqual([
      "version",
      "document",
      "grants",
      "positions",
      "added",
      "kept",
      "retired",
      "terminated",
      "appliedBy",
    ]);
  });

  it("loads through its upcaster as an apply that limited no drain, with no drain's end at all", async () => {
    const fixture = readEventFixture("TopologyApplied", 4);
    await reopen(fixture);

    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({ status: "applied", groups: [], groupsRetired: [], ...fixture.payload, earlier: [] });
    expect(Object.hasOwn(state, "drainEndsBy")).toBe(false);
  });
});

describe("the stored TopologyApplied v5", () => {
  it("reopens after the first apply: it appends unchanged but for its sequence, and loads through its upcaster into the state it records, with the last instant its drains may run and no limits", async () => {
    const fixture = readEventFixture("TopologyApplied", 5);
    await firstApply();
    const given = await world.log();
    const before = given.length;
    const first = given.find(({ type }) => type === "TopologyApplied")?.payload;

    const log = await reopen(fixture);
    // Written after the session's binding as well, it moves by that one event in a log without it.
    expect(log.slice(before)).toEqual([{ ...fixture, sequence: fixture.sequence - 1 }]);
    expect(fixture.streamVersion).toBe(2);
    // The apply's time plus its limit, computed once by the decision and kept, so replay never computes it.
    expect(fixture.payload.drainEndsBy).toBe(APPLIED_AGAIN_AT + DRAIN_LIMIT);
    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...fixture.payload,
      earlier: [{ ...first, groups: [], groupsRetired: [] }],
    });
    expect(state.status === "applied" && Object.keys(state.document)).toEqual([
      "topology",
      "teams",
      "positions",
      "roles",
    ]);
    expect(
      state.status === "applied" && [
        state.positions,
        state.added,
        state.kept,
        state.retired,
        state.terminated,
        state.drainEndsBy,
      ],
    ).toEqual([
      POSITIONS.slice(0, 3),
      [],
      KEYS.slice(0, 3),
      [{ key: "payments/workers-2", id: "position-4" }],
      [],
      APPLIED_AGAIN_AT + DRAIN_LIMIT,
    ]);
  });
});

describe("the stored TopologyApplied v6", () => {
  // While v6 is the version the code writes. When v7 arrives, this test moves
  // to the v7 fixture, and this one is only reopened.
  it("is what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.v).toBe(6);
    expect(eventFixture(written)).toEqual(written);
  });

  it("reopens after the first apply: it appends unchanged but for its sequence, and loads into the state it records, with the limits its file set as the file names them", async () => {
    const fixture = readEventFixture("TopologyApplied", 6);
    await firstApply();
    const given = await world.log();
    const before = given.length;
    const first = given.find(({ type }) => type === "TopologyApplied")?.payload;

    const log = await reopen(fixture);
    expect(log.slice(before)).toEqual([{ ...fixture, sequence: fixture.sequence - 1 }]);
    expect(fixture.streamVersion).toBe(2);
    const { state } = (await world.load(BUILD)).model;
    expect(state).toEqual({
      status: "applied",
      groups: [],
      groupsRetired: [],
      ...fixture.payload,
      earlier: [{ ...first, groups: [], groupsRetired: [] }],
    });
    // In the order the document keeps, whatever the file's: limits by name, teams by path.
    expect(state.status === "applied" && [state.document.limits, state.document.teamLimits]).toEqual([
      { pair_per_hour: 60, sender_per_day: "none" },
      [
        { team: "payments", limits: { mail_not_taken: 20 } },
        { team: "payments/api", limits: { pair_per_day: 1000 } },
      ],
    ]);
    // Kept apart from the teams, which feed a charter, so the teams are those version 5 recorded.
    expect(readEventFixture("TopologyApplied", 5).payload).toMatchObject({
      document: { teams: state.status === "applied" ? state.document.teams : [] },
    });
    expect(state.status === "applied" && state.drainEndsBy).toBe(APPLIED_AGAIN_AT + DRAIN_LIMIT);
  });
});

describe("the stored TopologyApplied v7", () => {
  it("makes the fixture by upcasting a v6 apply, before the writer ships", async () => {
    const written = await writtenByThisVersion();
    const { type, v, payload } = written;
    const current = { ...written, ...Topology.events.parse({ type, v, payload }) };
    expect(current.v).toBe(7);
    expect(eventFixture(current)).toStrictEqual(current);
  });
  it("reopens after a v6 first apply", async () => {
    await firstApply();
    const fixture = readEventFixture("TopologyApplied", 7);
    const log = await reopen(fixture);
    expect(log.at(-1)).toEqual({ ...fixture, sequence: fixture.sequence - 1 });
    expect((await world.load(BUILD)).model.at(2)).toStrictEqual(fixture.payload);
  });
});
