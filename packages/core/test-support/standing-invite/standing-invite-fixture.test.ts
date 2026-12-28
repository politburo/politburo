import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { commandId, type NewEvent, type StoredEvent } from "../../src/event/event.ts";
import type { EventBody } from "../../src/model/model.ts";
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
// the variant `position`. The redemption and the issue to one position are
// decided by the model (#489). It refuses a replacement as not built yet, so
// it cannot decide an issue that `replaces` or a revocation that names
// `replacedBy`: until replacing is built (#493) those two are written as the
// model writes one, their body read back through the schema a load reads it
// by, then stored through the event store, and once it is, they move to the
// model's decisions too.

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

/**
 * The redemption as the model decides it: a session of the same harness
 * takes back the seat its silent session left at `position-2`, the invite
 * having joined it in generation 1, so the join records what it replaced.
 */
function redeemedByTheModel(): NewEvent {
  const issue: StoredEvent<StandingInviteEvent> = {
    type: "StandingInviteIssued",
    v: 1,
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
        bindings: team.bindings,
        issuer: "signs_in",
        topology: team.topology,
      },
      { now: made(instant(REDEEMED_AT)), newId: () => "unused" },
    ),
  );
}

/** The event as the model will decide it: refused if its own schema refuses it, as a decision's read-back is. */
function decided(
  body: EventBody<StandingInviteEvent>,
  rest: Pick<NewEvent, "assertedBy" | "occurredAt" | "commandId">,
): NewEvent {
  standingInviteEvents.parse(body);
  return { ...body, stream, ...rest };
}

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

/** The invite's three events, written and stored in turn, as the log gives them. */
async function writtenByThisVersion(): Promise<readonly StoredEvent[]> {
  const events: readonly (readonly [NewEvent, number])[] = [
    [
      decided(
        { type: "StandingInviteIssued", v: 1, payload: issued },
        { assertedBy: ADA, occurredAt: made(instant(ISSUED_AT)), commandId: made(commandId("issue")) },
      ),
      ISSUED_AT,
    ],
    [redeemedByTheModel(), REDEEMED_AT],
    [
      decided(
        { type: "StandingInviteRevoked", v: 1, payload: revoked },
        { assertedBy: ADA, occurredAt: made(instant(REVOKED_AT)), commandId: made(commandId("replace")) },
      ),
      REVOKED_AT,
    ],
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
    for (const event of written) expect(eventFixture(event)).toEqual(event);
  });

  it("reopen: they append to a fresh log unchanged and read back as they were written", async () => {
    const fixtures = TYPES.map((type) => readEventFixture(type, 1));
    for (const each of fixtures) {
      const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
      await world.record([event], recordedAt);
    }

    expect(await world.log()).toEqual(fixtures);
    expect(fixtures.map(({ type, v, payload }) => standingInviteEvents.parse({ type, v, payload }))).toEqual([
      { type: "StandingInviteIssued", v: 1, payload: issued },
      { type: "StandingInviteRedeemed", v: 1, payload: redeemed },
      { type: "StandingInviteRevoked", v: 1, payload: revoked },
    ]);
  });

  it("keep the issue of an invite to one position, the other shape of what it covers, as the code writes it", async () => {
    const written = await issuedToPositionByThisVersion();

    expect(eventFixture(written, "position")).toEqual(written);
  });

  it("reopen the issue of an invite to one position, reading back its direct grant", async () => {
    const fixture = readEventFixture("StandingInviteIssued", 1, "position");
    const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
    await world.record([event], recordedAt);

    expect(await world.log()).toEqual([fixture]);
    expect(standingInviteEvents.parse({ type: fixture.type, v: fixture.v, payload: fixture.payload })).toEqual({
      type: "StandingInviteIssued",
      v: 1,
      payload: issuedToPosition,
    });
  });
});
