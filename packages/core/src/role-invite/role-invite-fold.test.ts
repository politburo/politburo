import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { StoredEvent } from "../event/event.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { instant } from "../time/time.ts";
import { parseGroupKey, parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";
import { RoleInvite, type RoleInviteEvent, type RoleInviteIssued, type RoleInviteRedeemed } from "./role-invite.ts";

// The fold over an invite's events, as a pure function: given events, then
// the state, or a throw for a history the decisions could never have made.

const INVITE = made(roleInviteId("invite-1"));

function issued(positions: readonly PositionId[], uses: number): StoredEvent<RoleInviteIssued> {
  return {
    type: "RoleInviteIssued",
    v: 2,
    stream: RoleInvite.stream(INVITE),
    streamVersion: 1,
    sequence: 1,
    recordedAt: made(instant(5_000)),
    assertedBy: { kind: "person", id: "ada" },
    occurredAt: made(instant(5_000)),
    commandId: command("issue"),
    payload: {
      topology: made(topologyName("build")),
      team: made(parseTeamPath("payments")),
      role: made(roleName("worker")),
      uses,
      expiresAt: made(instant(9_000)),
      issuedBy: { kind: "person", id: "ada" },
      target: { kind: "positions", positions },
    },
  };
}

function redeemed(position: PositionId, streamVersion: number): StoredEvent<RoleInviteRedeemed> {
  return {
    type: "RoleInviteRedeemed",
    v: 1,
    stream: RoleInvite.stream(INVITE),
    streamVersion,
    sequence: streamVersion,
    recordedAt: made(instant(6_000)),
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(6_000)),
    commandId: command(`redeem-${streamVersion}`),
    payload: { position },
  };
}

function ids(count: number): readonly PositionId[] {
  return Array.from({ length: count }, (_, index) => made(positionId(`position-${index + 1}`)));
}

/** An invite of one to six positions and uses up to their number, and the order some of them were taken in. */
const history = fc
  .integer({ min: 1, max: 6 })
  .chain((count) => fc.tuple(fc.constant(count), fc.integer({ min: 1, max: count })))
  .chain(([count, uses]) =>
    fc.tuple(fc.constant(ids(count)), fc.constant(uses), fc.shuffledSubarray([...ids(count)], { maxLength: uses })),
  );

function events(
  positions: readonly PositionId[],
  uses: number,
  taken: readonly PositionId[],
): readonly StoredEvent<RoleInviteEvent>[] {
  return [issued(positions, uses), ...taken.map((position, index) => redeemed(position, index + 2))];
}

describe("the fold over an invite's events", () => {
  it("is absent with no events", () => {
    expect(RoleInvite.fromEvents([]).state).toEqual({ status: "absent" });
  });

  it("keeps the issue's payload and lists the positions taken in the order taken", () => {
    fc.assert(
      fc.property(history, ([positions, uses, taken]) => {
        const { payload } = issued(positions, uses);
        expect(RoleInvite.fromEvents(events(positions, uses, taken)).state).toEqual({
          status: "issued",
          ...payload,
          taken,
        });
      }),
    );
  });

  it("gives the same state folded at once or one prefix at a time", () => {
    fc.assert(
      fc.property(history, ([positions, uses, taken]) => {
        const all = events(positions, uses, taken);
        for (let length = 1; length <= all.length; length += 1) {
          const state = RoleInvite.fromEvents(all.slice(0, length)).state;
          expect(state).toEqual({
            status: "issued",
            ...issued(positions, uses).payload,
            taken: taken.slice(0, length - 1),
          });
        }
      }),
    );
  });

  it("throws for one more redemption than the uses allow", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), (uses) => {
        const positions = ids(uses + 1);
        const extra = positions[uses];
        if (extra === undefined) throw new Error("One position more than the uses");
        const taken = [...positions.slice(0, uses), extra];
        expect(() => RoleInvite.fromEvents(events(positions, uses, taken))).toThrow(/uses are taken/);
      }),
    );
  });

  it("throws for a redemption of a position the invite does not name", () => {
    const [first, second] = ids(2);
    if (first === undefined || second === undefined) throw new Error("Two positions");
    expect(() => RoleInvite.fromEvents(events([first], 1, [second]))).toThrow(/does not name/);
  });

  it("folds a position taken again, as one released and free again would be", () => {
    const [first, second] = ids(2);
    if (first === undefined || second === undefined) throw new Error("Two positions");
    const invite = RoleInvite.fromEvents(events([first, second], 2, [first, first]));
    expect(invite.state.status === "issued" && invite.state.taken).toEqual([first, first]);
  });

  it("throws for a redemption before any issue, and for a second issue", () => {
    const [first] = ids(1);
    if (first === undefined) throw new Error("One position");
    expect(() => RoleInvite.fromEvents([redeemed(first, 1)])).toThrow(/follow an invite that is absent/);
    expect(() => RoleInvite.fromEvents([issued([first], 1), { ...issued([first], 1), streamVersion: 2 }])).toThrow(
      /cannot follow an invite that is issued/,
    );
  });
});

it("each group redemption opens a fresh position and consumes a use", () => {
  const [a, b, c] = ids(3);
  if (!a || !b || !c) throw new Error("Three positions");
  const first = issued([a, b], 2);
  const group = {
    ...first,
    payload: {
      ...first.payload,
      target: {
        kind: "group",
        group: made(parseGroupKey("payments/builders")),
        role: first.payload.role,
        appliedIn: 1,
      },
    },
  } as const;
  const once = [group, redeemed(a, 2)];
  expect(() => RoleInvite.fromEvents([...once, redeemed(a, 3)])).toThrow(/twice/);
  const twice = [...once, redeemed(b, 3)];
  expect(RoleInvite.fromEvents(twice).state).toMatchObject({ taken: [a, b] });
  expect(() => RoleInvite.fromEvents([...twice, redeemed(c, 4)])).toThrow(/uses are taken/);
});
