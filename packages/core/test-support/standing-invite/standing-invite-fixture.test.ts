import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { commandId, type NewEvent, type StoredEvent } from "../../src/event/event.ts";
import { parseEvent } from "../../src/model/model.ts";
import { positionId } from "../../src/position-id/position-id.ts";
import { StandingInvite } from "../../src/standing-invite/standing-invite.ts";
import {
  type StandingInviteEvent,
  type StandingInviteIssuedPayload,
  type StandingInviteRedeemedPayload,
  type StandingInviteRevokedPayload,
  standingInviteEvents,
} from "../../src/standing-invite/standing-invite-events.ts";
import { standingInviteId } from "../../src/standing-invite-id/standing-invite-id.ts";
import { instant } from "../../src/time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../../src/topology-document/topology-names.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { made, type TopologyWorld, topologyWorld } from "../topology/topology-world.ts";
import { type Applied, applied, heard, position } from "./standing-invite-given.ts";

// The stored StandingInviteIssued, StandingInviteRedeemed and
// StandingInviteRevoked v1 (#487), written by version 1 and reopened by every
// later one. Each carries every field its version has, the optional ones
// included, so a reopen reads all of them, and the issue of an invite to one
// position, the other shape of what an invite covers, is kept beside them as
// the variant `position`. Each is decided by the model: the redemption and the
// issue to one position since #489, and since the chain was built (#493) the
// issue, which replaces `standing-1`, and the revocation, which is the issue
// of `standing-3` replacing it in turn.

const ISSUED_AT = 1_797_379_200_000;
const DAY = 24 * 3_600_000;
const REDEEMED_AT = ISSUED_AT + DAY;
const LAST_HEARD_AT = REDEEMED_AT - 3_600_000;
const REVOKED_AT = REDEEMED_AT + DAY;

const INVITE = made(standingInviteId("standing-2"));
const stream = { kind: "standing-invite", id: INVITE } as const;
const ADA = { kind: "person", id: "ada" } as const;

const issued: StandingInviteIssuedPayload = {
  topology: made(topologyName("build")),
  covers: {
    kind: "role",
    team: made(parseTeamPath("payments")),
    role: made(roleName("worker")),
    positions: [made(positionId("position-1")), made(positionId("position-2")), made(positionId("position-3"))],
    seats: 2,
    direct: "not_allowed",
  },
  expiresAt: made(instant(ISSUED_AT + 90 * DAY)),
  issuedBy: ADA,
  replaces: [made(standingInviteId("standing-1"))],
};

const redeemed: StandingInviteRedeemedPayload = {
  position: made(positionId("position-2")),
  generation: 2,
  harness: { variable: "CLAUDE_CODE_SESSION_ID", id: "8d0c1f3e-5b6a-4c2d-9e7f-0a1b2c3d4e5f" },
  replaced: { generation: 1, lastHeardAt: made(instant(LAST_HEARD_AT)) },
};

const revoked: StandingInviteRevokedPayload = {
  revokedBy: ADA,
  replacedBy: made(standingInviteId("standing-3")),
};

// The topology the model judges by: payments' workers, the first three of
// which the role invite covers, and a lead to sort last, `position-9`, whose
// role directs, for the issue to one position.
const TEAM = {
  topology: "build",
  teams: { payments: { worker: { role: "worker", count: 8 }, zlead: { role: "lead" } } },
};
let team: Applied;
beforeAll(async () => {
  team = await applied(TEAM);
});

// The topology the chain is decided by: payments' three workers alone, so an
// issue for the role covers just the three the fixture records.
const CHAIN = { topology: "build", teams: { payments: { worker: { role: "worker", count: 3 } } } };
let chain: Applied;
beforeAll(async () => {
  chain = await applied(CHAIN);
});

const CLAUDE = { variable: "CLAUDE_CODE_SESSION_ID", id: "8d0c1f3e-5b6a-4c2d-9e7f-0a1b2c3d4e5f" } as const;
const BY_THIS = { kind: "standing_invite", id: INVITE } as const;

/** The one event a decision gave, or the reason it gave none. */
function only<E>(
  result:
    | { readonly ok: true; readonly value: readonly E[] }
    | { readonly ok: false; readonly error: { readonly code: string } },
): E {
  if (!result.ok) throw new Error(`The model refused: ${result.error.code}`);
  const [event, ...rest] = result.value;
  if (event === undefined || rest.length > 0) throw new Error("Expected one event");
  return event;
}

/** A decided event as the log stores it, recorded when it occurred. */
function stored(event: NewEvent, streamVersion: number, sequence: number): StoredEvent<StandingInviteEvent> {
  const body = standingInviteEvents.parse({ type: event.type, v: event.v, payload: event.payload });
  return { ...event, ...body, streamVersion, sequence, recordedAt: event.occurredAt };
}

const ASKED = {
  kind: "role",
  team: made(parseTeamPath("payments")),
  role: made(roleName("worker")),
  seats: 2,
} as const;
const WORKERS = [made(positionId("position-1")), made(positionId("position-2")), made(positionId("position-3"))];

/** The issue of `standing-1`, which the invite replaces and which replaced none. */
function standingOne(): StandingInvite {
  return StandingInvite.fromEvents([
    stored(
      only(
        StandingInvite.fromEvents([]).issue(
          {
            commandId: made(commandId("issue-first")),
            invite: made(standingInviteId("standing-1")),
            topology: made(topologyName("build")),
            covers: ASKED,
            issuedBy: ADA,
          },
          { bindings: chain.bindings, topology: chain.topology },
          { now: made(instant(ISSUED_AT - DAY)), newId: () => "unused" },
        ),
      ),
      1,
      1,
    ),
  ]);
}

/** The issue as the model decides it: the role's three workers, two seats at once, replacing `standing-1`. */
function issuedByTheModel(): NewEvent {
  const [event, ...rest] = decidedOk(
    StandingInvite.fromEvents([]).issue(
      {
        commandId: made(commandId("issue")),
        invite: INVITE,
        topology: made(topologyName("build")),
        covers: ASKED,
        replaces: made(standingInviteId("standing-1")),
        replacing: { chain: [], positions: WORKERS },
        issuedBy: ADA,
      },
      {
        bindings: chain.bindings,
        topology: chain.topology,
        replaced: { invite: standingOne(), chain: [], positions: WORKERS.map((each) => position(chain, each)) },
      },
      { now: made(instant(ISSUED_AT)), newId: () => "unused" },
    ),
  );
  // The invite it replaces decides its own revoke, through the policy that `revokedByTheModel` stands in for.
  if (event === undefined || rest.length > 0) throw new Error("Expected the issue alone");
  return event;
}

/**
 * The revocation as the model decides it: the invite, its one session at
 * `position-2`, revoked by its own decision when `standing-3` replaces it,
 * as the policy asks it in the issue's transaction, naming `standing-3`.
 */
function revokedByTheModel(): NewEvent {
  const [issue, join] = [stored(issuedByTheModel(), 1, 1), stored(redeemedByTheModel(), 2, 2)];
  const [revoke, ...rest] = decidedOk(
    StandingInvite.fromEvents([issue, join]).replace(
      {
        commandId: made(commandId("replace")),
        topology: made(topologyName("build")),
        replacedBy: made(standingInviteId("standing-3")),
        revokedBy: ADA,
      },
      { now: made(instant(REVOKED_AT)), newId: () => "unused" },
    ),
  );
  if (revoke === undefined || rest.length > 0) throw new Error("Expected the revoke of the invite replaced");
  return revoke;
}

/** The events a decision gave, or the reason it gave none. */
function decidedOk<E>(
  result:
    | { readonly ok: true; readonly value: readonly E[] }
    | { readonly ok: false; readonly error: { readonly code: string } },
): readonly E[] {
  if (!result.ok) throw new Error(`The model refused: ${result.error.code}`);
  return result.value;
}

/**
 * The redemption as the model decides it: a session of the same harness
 * takes back the seat its silent session left at `position-2`, the invite
 * having joined it in generation 1, so the join records what it replaced.
 */
function redeemedByTheModel(): NewEvent {
  const issue: StoredEvent<StandingInviteEvent> = {
    type: "StandingInviteIssued",
    v: 2,
    stream,
    streamVersion: 1,
    sequence: 1,
    assertedBy: ADA,
    occurredAt: made(instant(ISSUED_AT)),
    recordedAt: made(instant(ISSUED_AT)),
    commandId: made(commandId("issue")),
    payload: issued,
  };
  const first: StoredEvent<StandingInviteEvent> = {
    type: "StandingInviteRedeemed",
    v: 1,
    stream,
    streamVersion: 2,
    sequence: 2,
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(ISSUED_AT + 1_000)),
    recordedAt: made(instant(ISSUED_AT + 1_000)),
    commandId: made(commandId("join-first")),
    payload: { position: made(positionId("position-2")), generation: 1, harness: CLAUDE },
  };
  const seat = (text: string, ...steps: Parameters<typeof position>[2][]) => position(team, text, ...steps);
  return only(
    StandingInvite.fromEvents([issue, first]).join(
      {
        commandId: made(commandId("join")),
        topology: made(topologyName("build")),
        invite: INVITE,
        positions: issued.covers.kind === "role" ? issued.covers.positions : [],
        chain: [made(standingInviteId("standing-1"))],
        harness: CLAUDE,
      },
      {
        seats: [
          { position: seat("position-1"), heard: undefined },
          {
            position: seat("position-2", { kind: "bound", generation: 1, by: BY_THIS, at: ISSUED_AT + 1_000 }),
            heard: heard("position-2", 1, LAST_HEARD_AT),
          },
          { position: seat("position-3"), heard: undefined },
        ],
        chain: [standingOne()],
        bindings: team.bindings,
        issuer: "signs_in",
        topology: team.topology,
      },
      { now: made(instant(REDEEMED_AT)), newId: () => "unused" },
    ),
  );
}

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

/** The invite's three events, written and stored in turn, as the log gives them. */
async function writtenByThisVersion(): Promise<readonly StoredEvent[]> {
  const events: readonly (readonly [NewEvent, number])[] = [
    [issuedByTheModel(), ISSUED_AT],
    [redeemedByTheModel(), REDEEMED_AT],
    [revokedByTheModel(), REVOKED_AT],
  ];
  for (const [event, at] of events) await world.record([event], made(instant(at)));
  return world.log();
}

const TYPES = ["StandingInviteIssued", "StandingInviteRedeemed", "StandingInviteRevoked"] as const;

const issuedToPosition: StandingInviteIssuedPayload = {
  topology: made(topologyName("build")),
  covers: { kind: "position", position: made(positionId("position-9")), direct: "allowed" },
  expiresAt: made(instant(ISSUED_AT + 90 * DAY)),
  issuedBy: ADA,
  replaces: [],
};

/** The issue of an invite to one position, in a stream of its own, as the model decides it. */
async function issuedToPositionByThisVersion(): Promise<StoredEvent> {
  const created = team.created.get("position-9");
  if (created === undefined) throw new Error("No position-9 was created");
  const event = only(
    StandingInvite.fromEvents([]).issue(
      {
        commandId: made(commandId("issue-position")),
        invite: made(standingInviteId("standing-9")),
        topology: made(topologyName("build")),
        covers: { kind: "position", position: created.payload.key, direct: "allowed" },
        issuedBy: ADA,
      },
      { bindings: team.bindings, topology: team.topology },
      { now: made(instant(ISSUED_AT)), newId: () => "unused" },
    ),
  );
  await world.record([event], made(instant(ISSUED_AT)));
  const [stored, ...rest] = await world.log();
  if (stored === undefined || rest.length > 0) throw new Error("Expected the one issue in the log");
  return stored;
}

describe("the stored standing invite events v1", () => {
  // While v1 is the version written. When a v2 of one arrives, its test moves
  // to the v2 fixture, and this one is only reopened.
  it("are what the code writes now, field for field", async () => {
    const written = await writtenByThisVersion();

    expect(written.map((event) => event.type)).toEqual(TYPES);
    for (const event of written) {
      expect(event.v).toBe(1);
      expect(eventFixture(event)).toStrictEqual(event);
    }
  });

  it("reopen: they append to a fresh log unchanged and read back as they were written", async () => {
    const fixtures = TYPES.map((type) => readEventFixture(type, 1));
    for (const each of fixtures) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([event], recordedAt);
    }

    expect(await world.log()).toEqual(fixtures);
    expect(fixtures.map(({ type, v, payload }) => standingInviteEvents.parse({ type, v, payload }))).toEqual([
      { type: "StandingInviteIssued", v: 2, payload: issued },
      { type: "StandingInviteRedeemed", v: 1, payload: redeemed },
      { type: "StandingInviteRevoked", v: 1, payload: revoked },
    ]);
  });

  it("keep the issue of an invite to one position, the other shape of what it covers, as the code writes it", async () => {
    const written = await issuedToPositionByThisVersion();

    expect(written.v).toBe(1);
    expect(eventFixture(written, "position")).toEqual(written);
  });

  it("reopen the issue of an invite to one position, reading back its direct grant", async () => {
    const fixture = readEventFixture("StandingInviteIssued", 1, "position");
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    await world.record([event], recordedAt);

    expect(await world.log()).toEqual([fixture]);
    expect(standingInviteEvents.parse({ type: fixture.type, v: fixture.v, payload: fixture.payload })).toEqual({
      type: "StandingInviteIssued",
      v: 2,
      payload: issuedToPosition,
    });
  });
});

// The test supplies the group cover because no v1 issue can upcast to it.
// The schema and store write the fixture until step 9 can regenerate it from
// the actual issue decision, before the first v2 write reaches a deployment.
// A second issue must have its own stream.
describe("StandingInviteIssued v2", () => {
  const covers = {
    kind: "group",
    group: "payments/web/workers",
    role: "worker",
    appliedIn: 2,
    seats: 2,
    direct: "not_allowed",
  };
  it("stores the group target with its replacement chain", async () => {
    const prior = readEventFixture("StandingInviteIssued", 1);
    const owner = { kind: "person", id: "owner" } as const;
    const event = parseEvent(StandingInvite, {
      ...prior,
      v: 2,
      assertedBy: owner,
      payload: { ...issued, issuedBy: owner, covers },
    });
    await world.record([event], event.recordedAt);
    const [stored] = await world.log();
    if (!stored) throw new Error("Expected a stored group issue");
    expect(stored.payload).toStrictEqual({ ...issued, issuedBy: owner, covers });
    expect(eventFixture(stored)).toStrictEqual(stored);
  });

  it("reopens both issue versions and a group's redemption and revoke in one log", async () => {
    const position = readEventFixture("StandingInviteIssued", 1, "position");
    const group = readEventFixture("StandingInviteIssued", 2);
    const fixtures = [
      group,
      readEventFixture("StandingInviteRedeemed", 1),
      readEventFixture("StandingInviteRevoked", 1),
      position,
    ];
    for (const event of fixtures) await world.record([event], event.recordedAt);
    const log = await world.log();
    expect(log).toStrictEqual([...fixtures.slice(0, 3), { ...position, sequence: 4 }]);
    const model = (id: string) =>
      StandingInvite.fromEvents(
        log.filter((each) => each.stream.id === id).map((each) => parseEvent(StandingInvite, each)),
      );
    expect(model(position.stream.id).state).toMatchObject(issuedToPosition);
    expect(model(group.stream.id).state).toMatchObject({
      covers,
      replaces: issued.replaces,
      lastJoins: { [redeemed.position]: redeemed },
      revoked: { kind: "replaced" },
    });
  });
});
