import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commandId, type NewEvent, type StoredEvent } from "../../src/event/event.ts";
import type { EventBody } from "../../src/model/model.ts";
import { positionId } from "../../src/position-id/position-id.ts";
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

// The stored StandingInviteIssued, StandingInviteRedeemed and
// StandingInviteRevoked v1 (#487), written by version 1 and reopened by every
// later one. Each carries every field its version has, the optional ones
// included, so a reopen reads all of them, and the issue of an invite to one
// position, the other shape of what an invite covers, is kept beside them as
// the variant `position`. The model (#489) refuses a replacement as not built
// yet, so it cannot decide an issue that `replaces` or a revocation that
// names `replacedBy`. Until replacing is built each is written as the model
// writes one: its body read back through the schema a load reads it by, then
// stored through the event store. Once it is, "is what the code writes" moves
// to the model's decisions.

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
    [
      decided(
        { type: "StandingInviteRedeemed", v: 1, payload: redeemed },
        {
          assertedBy: { kind: "control_plane" },
          occurredAt: made(instant(REDEEMED_AT)),
          commandId: made(commandId("join")),
        },
      ),
      REDEEMED_AT,
    ],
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

/** The issue of an invite to one position, in a stream of its own. */
async function issuedToPositionByThisVersion(): Promise<StoredEvent> {
  const body = { type: "StandingInviteIssued", v: 1, payload: issuedToPosition } as const;
  standingInviteEvents.parse(body);
  const event: NewEvent = {
    ...body,
    stream: { kind: "standing-invite", id: made(standingInviteId("standing-9")) },
    assertedBy: ADA,
    occurredAt: made(instant(ISSUED_AT)),
    commandId: made(commandId("issue-position")),
  };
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
