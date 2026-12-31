import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  at,
  command,
  made,
  noNewIds,
  type TopologyWorld,
  topologyWorld,
} from "../../test-support/topology/topology-world.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { CommandId, StoredEvent } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { duration, instant } from "../time/time.ts";
import type { ApplyTopology } from "../topology/topology.ts";
import {
  parseGroupKey,
  parsePositionKey,
  parseTeamPath,
  positionName,
  roleName,
  topologyName,
} from "../topology-document/topology-names.ts";
import { TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import {
  type ApplyPositionVersion,
  type BindSession,
  type CharterHandedOver,
  type CreatePosition,
  type PositionWrittenEvent as CurrentPositionEvent,
  type DrainPosition,
  type HandOverCharter,
  Position,
  type PositionCreated,
  type PositionCreatedPayload,
  type PositionDrainApplied,
  type PositionDrainExpired,
  type PositionEvent,
  type PositionHandOverDeclared,
  type PositionRetired,
  type PositionRetiredPayload,
  type PositionVersionApplied,
  type RemovePosition,
  type RetirePosition,
  type SessionBound,
} from "./position.ts";
import {
  type PositionCreatedV1,
  type PositionCreatedV1Payload,
  type SessionBoundV1,
  type SessionBoundV1Payload,
  type SessionBoundV2,
  type SessionBoundV2Payload,
  upcastPositionDrainAppliedV1,
  upcastSessionBoundV1,
  upcastSessionBoundV2,
} from "./position-upcasters.ts";

// Given events, when ApplyTopology, then the positions it creates: the
// topology decides the apply, and each position decides its own creation.

let world: TopologyWorld;
beforeEach(() => {
  world = topologyWorld();
});
afterEach(() => world.dispose());

const BUILD = made(topologyName("build"));

/** A step's time for a lapse in the fold's property: past mail from the epoch's gap and the wait before telling. */
const LAPSE_FROM = UNREAD_GAP + 1 + TELL_AFTER;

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

function apply(
  overrides: Partial<Omit<ApplyTopology, "removing" | "addingBack">> = {},
): Omit<ApplyTopology, "removing" | "addingBack"> {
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

type PositionWrittenEvent = CurrentPositionEvent | PositionCreatedV1;

/** A PositionCreated as an earlier apply would have recorded it, at version 1, with its payload open to change. */
function created(
  position: string,
  payload: Partial<PositionCreatedV1Payload> = {},
  commandId: CommandId = command("earlier"),
): PositionCreatedV1 {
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

    // The apply's own event comes first, and its first owner's binding last.
    expect(result.ok && result.value.slice(1, -1)).toEqual(
      POSITIONS.map(({ id: position, key, team, role }, index) => ({
        type: "PositionCreated",
        v: 2,
        stream: { kind: "position", id: position },
        streamVersion: 1,
        sequence: index + 2,
        assertedBy: { kind: "control_plane" },
        occurredAt: 5_000,
        recordedAt: 5_000,
        commandId: "apply",
        payload: { topology: "build", topologyVersion: 1, key, team, role, origin: { kind: "apply" } },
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
        origin: { kind: "apply" },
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
      {
        topology: "build",
        topologyVersion: 1,
        key: "payments/lead",
        team: "payments",
        role: "lead",
        origin: { kind: "apply" },
      },
    ]);
  });

  it("throws when it would record an event its own schema refuses, such as topology version 0", () => {
    expect(() => Position.fromEvents([]).create({ ...CREATE, topologyVersion: 0 }, at(5_000))).toThrow(
      /CreatePosition decided an event its own schema refuses/,
    );
  });
});

/** The origin of a position an apply opened, which a version 1 creation upcasts to. */
const APPLY = { kind: "apply" } as const;

/**
 * The events as a load reads them: each through the model's schema, so an
 * older version is upcast as it is from the log, numbered in order.
 */
function stored(
  events: readonly (PositionEvent | PositionWrittenEvent | SessionBoundV1)[],
): readonly StoredEvent<PositionEvent>[] {
  return events.map((event, index) => ({
    stream: event.stream,
    assertedBy: event.assertedBy,
    occurredAt: event.occurredAt,
    commandId: event.commandId,
    ...Position.events.parse({ type: event.type, v: event.v, payload: event.payload }),
    streamVersion: index + 1,
    sequence: index + 1,
    recordedAt: made(instant(500)),
  }));
}

/** A SessionBound as an earlier report-in would have recorded it. */
function bound(position: string, generation: number, code = `code-${generation}`): SessionBound {
  return {
    type: "SessionBound",
    v: 4,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(600)),
    commandId: command(`report-${generation}`),
    payload: { generation, boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(code)) }, charterVersion: 1 },
  };
}

function bind(code: string, commandId = "report"): BindSession {
  return {
    commandId: command(commandId),
    position: id("position-1"),
    boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId(code)) },
  };
}

describe("deciding a binding", () => {
  it("binds a created position's first session as generation 1, asserted by the control plane", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    expect(position.bind(bind("code-1"), at(6_000))).toEqual({
      ok: true,
      value: [
        {
          type: "SessionBound",
          v: 4,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 6_000,
          commandId: "report",
          payload: { generation: 1, boundBy: { kind: "enrolment_code", id: "code-1" }, charterVersion: 1 },
        },
      ],
    });
  });

  it("records what bound the session: a role invite's redemption as well as an enrolment code's, and nothing else the command carries", () => {
    const position = Position.fromEvents(stored([created("position-1")]));
    // Keys beyond the command's type, as a caller's object may carry: the
    // event's schema is strict, so a binding that copied them would not load.
    const boundBy = { kind: "role_invite" as const, id: made(roleInviteId("invite-1")), note: "dropped" };
    const command_: BindSession = { ...{ ...bind("unused"), note: "dropped" }, boundBy };

    const decided = position.bind(command_, at(6_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 1, boundBy: { kind: "role_invite", id: "invite-1" }, charterVersion: 1 },
    ]);
  });

  it("records a standing invite's join as what bound the session, and nothing else its source carries", () => {
    const position = Position.fromEvents(stored([created("position-1")]));
    const boundBy = { kind: "standing_invite" as const, id: made(standingInviteId("standing-1")), note: "dropped" };

    const decided = position.bind({ ...bind("unused"), boundBy }, at(6_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 1, boundBy: { kind: "standing_invite", id: "standing-1" }, charterVersion: 1 },
    ]);
  });

  it("replaces a bound session with the next generation", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2)]),
    );

    const decided = position.bind(bind("code-9"), at(6_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 3, boundBy: { kind: "enrolment_code", id: "code-9" }, charterVersion: 1 },
    ]);
  });

  it("records as the charter version the version of the topology the position belongs to", () => {
    const position = Position.fromEvents(stored([created("position-1", { topologyVersion: 3 })]));

    const decided = position.bind(bind("code-1"), at(6_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 1, boundBy: { kind: "enrolment_code", id: "code-1" }, charterVersion: 3 },
    ]);
  });

  it("refuses a position never created with position_unknown", () => {
    expect(Position.fromEvents([]).bind(bind("code-1"), at(6_000))).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
  });

  it("refuses to create a bound position again", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    const again = { commandId: command("again"), position: id("position-1"), ...created("position-1").payload };

    expect(position.create(again, at(6_000))).toEqual({ ok: false, error: { code: "position_already_created" } });
  });
});

describe("which session token a position admits", () => {
  it("admits none while no session is bound, nor for a position never created", () => {
    expect([Position.fromEvents([]).admits(1), Position.fromEvents(stored([created("position-1")])).admits(1)]).toEqual(
      [false, false],
    );
  });

  it("admits only the generation of the latest binding", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2)]),
    );

    expect([0, 1, 2, 3].map((generation) => position.admits(generation))).toEqual([false, false, true, false]);
  });
});

describe("where a session of a position stands", () => {
  it("is unbound for every generation while no session is bound, and for a position never created", () => {
    const created1 = Position.fromEvents(stored([created("position-1")]));

    expect([Position.fromEvents([]).standing(1), created1.standing(1), created1.standing(0)]).toEqual([
      "unbound",
      "unbound",
      "unbound",
    ]);
  });

  it("is current for the latest binding's generation, replaced for each earlier one, and unbound past it", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2), bound("position-1", 3)]),
    );

    expect([1, 2, 3, 4].map((generation) => position.standing(generation))).toEqual([
      "replaced",
      "replaced",
      "current",
      "unbound",
    ]);
  });

  it("is unbound for a generation no binding could have, below the first or not a whole number", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2)]),
    );

    expect([0, -1, 1.5, Number.NaN].map((generation) => position.standing(generation))).toEqual([
      "unbound",
      "unbound",
      "unbound",
      "unbound",
    ]);
  });
});

describe("one bound session at a time", () => {
  // Over any sequence of bindings, of applies that carry the position to a
  // new version and of charters handed over, each decided by the model and
  // folded back in: the position holds the latest session alone, its
  // generation counts the bindings, whatever versions came between, each
  // binding records the version the position was at, a handover is refused
  // to any generation but the bound session's (before any binding, to a
  // session replaced, to one never bound) and records the version the
  // position is at,
  // the last charter is that of the latest handover since the latest binding,
  // else the binding's, and only the latest generation's token is admitted.
  // A retirement is taken only while no session was ever bound, at a version
  // past the position's, which stays the last it held; every decision after
  // it is refused, and a retired position admits no token. A drain is taken
  // only while a session is bound, at a version past the position's, which
  // stays the last it held; a binding, a later version, a retirement and a
  // second drain are refused after it, a charter is still handed over at the
  // position's version, and the session bound keeps its token. A drain ends
  // only while one is under way, by the draining session's hand-over or an
  // owner's command, in a retirement at the version that began it; the
  // position then keeps its last session's generation, reads it as retired,
  // admits no token and refuses every decision, as one an apply retired does.
  // A lapse of a bound session's asks, its mail long unattended, is recorded
  // once per binding, whether the position is bound or draining, and refused
  // as told until another binding; the session holds it through applies,
  // charters handed over and a drain, and a new binding holds none.
  it("holds the latest binding alone, numbered by how many came before it, each at the version it was made at", () => {
    const step = fc.oneof(
      {
        arbitrary: fc.record({
          kind: fc.constant("bind" as const),
          code: fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,11}$/),
        }),
        weight: 3,
      },
      { arbitrary: fc.record({ kind: fc.constant("apply" as const) }), weight: 3 },
      // How far the handover's generation is from the bound one's: the
      // current session, an earlier one or one never bound.
      {
        arbitrary: fc.record({ kind: fc.constant("handOver" as const), offset: fc.constantFrom(0, 0, -1, -2, 1) }),
        weight: 3,
      },
      // Rarer than the others, so most runs bind and apply for a while first.
      { arbitrary: fc.record({ kind: fc.constant("retire" as const) }), weight: 1 },
      { arbitrary: fc.record({ kind: fc.constant("drain" as const) }), weight: 1 },
      { arbitrary: fc.record({ kind: fc.constant("lapse" as const) }), weight: 2 },
      // A drain's end by the draining session's hand-over, whose generation is
      // as far from the bound one's as `offset` says, or by an owner.
      {
        arbitrary: fc.record({
          kind: fc.constant("endDrain" as const),
          by: fc.constantFrom("hand-over" as const, "owner" as const),
          offset: fc.constantFrom(0, 0, -1, 1),
        }),
        weight: 2,
      },
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 25 }), (steps) => {
        let events: readonly PositionWrittenEvent[] = [created("position-1")];
        let version = 1;
        const codes: string[] = [];
        const versionsBound: number[] = [];
        const versionsHandedOver: number[] = [];
        // The version of the latest handover since the latest binding.
        let handedOver: number | undefined;
        // The version that retired the position, once one has.
        let retiredIn: number | undefined;
        // The version whose apply began the position's drain, once one has.
        let drainAppliedIn: number | undefined;
        // Whether the position's drain has ended.
        let drainEnded: "hand_over" | "owner" | undefined;
        // Whether a lapse of the asks was recorded since the latest binding.
        let lapsed = false;
        // When the latest binding was recorded: each step decides at its own time.
        let boundAt = 0;
        // Mail unread since the epoch, and no contact: unattended, and long enough to record, at any step's time.
        const lapseAsk = (position: Position, index: number) =>
          position.lapseAsk(
            {
              commandId: command(`lapse-${index}`),
              position: id("position-1"),
              unread: { kind: "waiting", count: 1, oldestAt: made(instant(0)) },
            },
            at(LAPSE_FROM + index),
          );
        const endDrain = (
          position: Position,
          each: { readonly by: "hand-over" | "owner"; readonly offset: number },
          index: number,
          context: CallContext,
        ) =>
          each.by === "hand-over"
            ? position.declareHandOver(
                {
                  commandId: command(`hand-over-${index}`),
                  position: id("position-1"),
                  generation: versionsBound.length + each.offset,
                },
                context,
              )
            : position.endDrain(
                {
                  commandId: command(`end-drain-${index}`),
                  position: id("position-1"),
                  endedBy: { kind: "person", id: "ada" },
                },
                context,
              );
        steps.forEach((each, index) => {
          const position = Position.fromEvents(stored(events));
          const context = at(6_000 + index);
          if (retiredIn !== undefined || drainEnded !== undefined) {
            const later = (retiredIn ?? version) + 1;
            const decided =
              each.kind === "bind"
                ? position.bind(bind(each.code, `report-${index}`), context)
                : each.kind === "apply"
                  ? position.applyVersion(applyVersion(version + 1), context)
                  : each.kind === "retire"
                    ? position.retire(retire(later), context)
                    : each.kind === "drain"
                      ? position.drain(drain(later), context)
                      : each.kind === "endDrain"
                        ? endDrain(position, each, index, context)
                        : each.kind === "lapse"
                          ? lapseAsk(position, index)
                          : position.handOverCharter(
                              handOver(Math.max(0, versionsBound.length + each.offset)),
                              context,
                            );
            expect(decided).toEqual({ ok: false, error: { code: "position_retired" } });
            return;
          }
          if (each.kind === "endDrain") {
            const decided = endDrain(position, each, index, context);
            if (drainAppliedIn === undefined) {
              expect(decided).toEqual({ ok: false, error: { code: "position_not_draining" } });
              return;
            }
            if (each.by === "hand-over" && each.offset !== 0) {
              expect(decided).toEqual({ ok: false, error: { code: "hand_over_session_not_current" } });
              return;
            }
            if (!decided.ok) throw new Error(`A drain's end was refused: ${decided.error.code}`);
            expect(decided.value.map((event) => [event.type, event.assertedBy, event.payload])).toEqual([
              ...(each.by === "hand-over"
                ? [
                    [
                      "PositionHandOverDeclared",
                      { kind: "position", id: "position-1" },
                      { generation: versionsBound.length },
                    ],
                  ]
                : []),
              [
                "PositionRetired",
                each.by === "hand-over" ? { kind: "control_plane" } : { kind: "person", id: "ada" },
                { topologyVersion: drainAppliedIn, ended: { by: "drain_end" } },
              ],
            ]);
            drainEnded = each.by === "hand-over" ? "hand_over" : "owner";
            events = [...events, ...decided.value];
            return;
          }
          if (each.kind === "lapse") {
            const decided = lapseAsk(position, index);
            if (versionsBound.length === 0) {
              expect(decided).toEqual({ ok: false, error: { code: "position_session_not_bound" } });
              return;
            }
            if (lapsed) {
              expect(decided).toEqual({ ok: false, error: { code: "position_ask_lapse_told" } });
              return;
            }
            if (!decided.ok) throw new Error(`A lapse was refused: ${decided.error.code}`);
            expect(
              decided.value.map((event) =>
                event.type === "PositionAskLapsed" ? event.payload.generation : event.type,
              ),
            ).toEqual([versionsBound.length]);
            lapsed = true;
            events = [...events, ...decided.value];
            return;
          }
          if (drainAppliedIn !== undefined && each.kind !== "handOver") {
            const decided =
              each.kind === "bind"
                ? position.bind(bind(each.code, `report-${index}`), context)
                : each.kind === "apply"
                  ? position.applyVersion(applyVersion(version + 1), context)
                  : each.kind === "retire"
                    ? position.retire(retire(version + 1), context)
                    : position.drain(drain(version + 1), context);
            expect(decided).toEqual({ ok: false, error: { code: "position_draining" } });
            return;
          }
          if (each.kind === "drain") {
            const decided = position.drain(drain(version + 1), context);
            if (versionsBound.length === 0) {
              expect(decided).toEqual({ ok: false, error: { code: "position_session_not_bound" } });
              return;
            }
            if (!decided.ok) throw new Error(`A drain was refused: ${decided.error.code}`);
            expect(decided.value.map((event) => event.payload)).toEqual([
              { topologyVersion: version + 1, generation: versionsBound.length },
            ]);
            drainAppliedIn = version + 1;
            events = [...events, ...decided.value];
            return;
          }
          if (each.kind === "retire") {
            const decided = position.retire(retire(version + 1), context);
            if (versionsBound.length > 0) {
              expect(decided).toEqual({ ok: false, error: { code: "position_session_bound" } });
              return;
            }
            if (!decided.ok) throw new Error(`A retirement was refused: ${decided.error.code}`);
            retiredIn = version + 1;
            events = [...events, ...decided.value];
            return;
          }
          if (each.kind === "handOver") {
            const generation = versionsBound.length + each.offset;
            if (generation < 0) return;
            const decided = position.handOverCharter(
              { commandId: command(`charter-${index}`), position: id("position-1"), generation },
              context,
            );
            if (each.offset !== 0 || versionsBound.length === 0) {
              expect(decided).toEqual({ ok: false, error: { code: "charter_session_not_current" } });
              return;
            }
            if (!decided.ok) throw new Error(`A handover was refused: ${decided.error.code}`);
            versionsHandedOver.push(version);
            handedOver = version;
            events = [...events, ...decided.value];
            return;
          }
          if (each.kind === "apply") version += 1;
          else {
            codes.push(each.code);
            versionsBound.push(version);
            boundAt = 6_000 + index;
            handedOver = undefined;
            lapsed = false;
          }
          const decided =
            each.kind === "bind"
              ? position.bind(bind(each.code, `report-${index}`), context)
              : position.applyVersion(
                  { commandId: command(`reapply-${index}`), position: id("position-1"), topologyVersion: version },
                  context,
                );
          if (!decided.ok) throw new Error(`A ${each.kind} was refused: ${decided.error.code}`);
          events = [...events, ...decided.value];
        });
        const position = Position.fromEvents(stored(events));
        const bindings = events.flatMap((event) => (event.type === "SessionBound" ? [event.payload] : []));

        expect(bindings.map((binding) => binding.generation)).toEqual(codes.map((_code, index) => index + 1));
        expect(bindings.map((binding) => binding.charterVersion)).toEqual(versionsBound);
        expect(
          events.flatMap((event) => (event.type === "CharterHandedOver" ? [event.payload.charterVersion] : [])),
        ).toEqual(versionsHandedOver);
        expect(position.lastCharterVersion()).toBe(
          drainEnded !== undefined ? undefined : (handedOver ?? versionsBound.at(-1)),
        );
        expect(position.state.status !== "absent" && position.state.topologyVersion).toBe(version);
        const last = codes.at(-1);
        if (retiredIn !== undefined) {
          expect(position.state).toEqual({
            status: "retired",
            ...created("position-1", { topologyVersion: version }).payload,
            origin: APPLY,
            retiredBy: "apply",
            retiredIn,
          });
        } else if (drainEnded !== undefined) {
          expect(position.state).toEqual({
            status: "retired",
            ...created("position-1", { topologyVersion: version }).payload,
            origin: APPLY,
            retiredBy: "drain_end",
            retiredIn: drainAppliedIn,
            lastGeneration: codes.length,
            drainEndedBy: drainEnded,
          });
          expect(position.standing(codes.length)).toBe("retired");
        } else if (last === undefined) {
          expect(position.state.status).toBe("created");
        } else {
          const places = stored(events).filter((event) => event.type === "SessionBound");
          for (const [index, { sequence }] of places.entries()) {
            const expected =
              index + 1 === places.length && handedOver !== undefined
                ? events.findLastIndex((event) => event.type === "CharterHandedOver") + 1
                : sequence;
            expect(position.charterSequence(index + 1)).toBe(expected);
          }
          const bindingPlace = places.reduce<object | undefined>(
            (previous, { sequence }) => (previous === undefined ? { sequence } : { sequence, previous }),
            undefined,
          );
          const session = {
            bindingPlace,
            generation: codes.length,
            boundAt,
            boundBy: { kind: "enrolment_code", id: last },
            charterVersion: versionsBound.at(-1),
            ...(handedOver === undefined
              ? {}
              : {
                  charterHandedOver: handedOver,
                  handoverSequence: events.findLastIndex((event) => event.type === "CharterHandedOver") + 1,
                }),
            ...(lapsed ? { askLapsed: { present: false } } : {}),
          };
          expect(position.state).toEqual({
            ...created("position-1", { topologyVersion: version }).payload,
            origin: APPLY,
            session,
            ...(drainAppliedIn === undefined ? { status: "bound" } : { status: "draining", drainAppliedIn }),
          });
        }
        const admitted = Array.from({ length: codes.length + 2 }, (_unused, generation) => generation).filter(
          (generation) => position.admits(generation),
        );
        expect(admitted).toEqual(last === undefined || drainEnded !== undefined ? [] : [codes.length]);
      }),
    );
  });
});

describe("replaying a position's stream", () => {
  it("throws on a SessionBound before the position is created", async () => {
    await world.given(bound("position-1", 1));

    await expect(world.loadPosition(id("position-1"))).rejects.toThrow(
      /SessionBound cannot follow a position that is absent, in position\/position-1 at stream version 1/,
    );
  });

  it("throws on a SessionBound whose generation is not the next: the first must be 1, and none may skip or repeat", async () => {
    const cases = [
      { events: [created("position-1"), bound("position-1", 2)], message: /generation 2 where 1 is next/ },
      {
        events: [created("position-1"), bound("position-1", 1), bound("position-1", 3)],
        message: /generation 3 where 2 is next/,
      },
      {
        events: [created("position-1"), bound("position-1", 1), bound("position-1", 1)],
        message: /generation 1 where 2 is next/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(message);
    }
  });

  it("throws on a SessionBound its schema refuses: generation 0, a fraction, an unknown key, a malformed source, an unknown version", async () => {
    const event = bound("position-1", 1);
    const v2Payload = { generation: 1, enrolmentCode: "code-1", charterVersion: 1 };
    const { charterVersion: _charterVersion, ...v1Payload } = v2Payload;
    const { charterVersion: _v4Charter, ...v4NoCharter } = event.payload;
    const refused = [
      { ...event, payload: { ...event.payload, generation: 0 } },
      { ...event, payload: { ...event.payload, generation: 1.5 } },
      { ...event, payload: { ...event.payload, session: "s-1" } },
      { ...event, payload: { ...event.payload, boundBy: { kind: "enrolment_code", id: "code 1" } } },
      { ...event, payload: { ...event.payload, boundBy: { kind: "role_invite", id: "invite 1" } } },
      { ...event, payload: { ...event.payload, boundBy: { kind: "standing_invite", id: "standing 1" } } },
      { ...event, payload: { ...event.payload, boundBy: { kind: "password", id: "code-1" } } },
      { ...event, payload: { ...event.payload, boundBy: { kind: "enrolment_code", id: "code-1", by: "ada" } } },
      { ...event, payload: { ...event.payload, boundBy: "code-1" } },
      { ...event, payload: { ...event.payload, charterVersion: 0 } },
      // Version 4 always records the charter version; only version 1 lacks it.
      { ...event, payload: v4NoCharter },
      { ...event, v: 3, payload: v4NoCharter },
      // Version 4 names its source; a version 4 with version 2's field is not one the code wrote.
      { ...event, payload: v2Payload },
      // Version 3 could name no standing invite, so a version 3 that does is not one the code wrote.
      { ...event, v: 3, payload: { ...event.payload, boundBy: { kind: "standing_invite", id: "standing-1" } } },
      { ...event, v: 2 },
      { ...event, v: 2, payload: { ...v2Payload, enrolmentCode: "code 1" } },
      { ...event, v: 2, payload: v1Payload },
      // Version 1 never recorded a charter version, so a version 1 that carries it is not one the code wrote.
      { ...event, v: 1, payload: v2Payload },
      { ...event, v: 1, payload: { ...v1Payload, generation: 0 } },
      { ...event, v: 5 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(created("position-1"), raw);
        await expect(each.loadPosition(id("position-1"))).rejects.toThrow(
          /Event SessionBound v[12345] in position\/position-1 at stream version 2 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });

  it("reads a SessionBound bound by a role invite", async () => {
    const event: SessionBound = {
      ...bound("position-1", 1),
      payload: {
        generation: 1,
        boundBy: { kind: "role_invite", id: made(roleInviteId("invite-1")) },
        charterVersion: 1,
      },
    };
    await world.given(created("position-1"), event);

    const { state } = (await world.loadPosition(id("position-1"))).model;

    expect(state.status === "bound" && state.session).toEqual({
      generation: 1,
      boundAt: 600,
      bindingPlace: { sequence: 2 },
      boundBy: { kind: "role_invite", id: "invite-1" },
      charterVersion: 1,
    });
  });

  it("reads a SessionBound version 1 as version 4 bound by its code, with no charter version, since that binding was given no charter", async () => {
    const payload: SessionBoundV1Payload = { generation: 1, enrolmentCode: made(enrolmentCodeId("code-1")) };
    const v1: SessionBoundV1 = { ...bound("position-1", 1), v: 1, payload };
    await world.given(created("position-1"), v1);

    const { state } = (await world.loadPosition(id("position-1"))).model;

    expect(state.status === "bound" && state.session).toEqual({
      generation: 1,
      boundAt: 600,
      bindingPlace: { sequence: 2 },
      boundBy: { kind: "enrolment_code", id: "code-1" },
    });
    expect(state.status === "bound" && Object.hasOwn(state.session, "charterVersion")).toBe(false);
    expect(Position.events.parse({ type: v1.type, v: v1.v, payload: v1.payload })).toEqual({
      type: "SessionBound",
      v: 4,
      payload: { generation: 1, boundBy: { kind: "enrolment_code", id: "code-1" } },
    });
  });

  it("reads a SessionBound version 2 as version 4 bound by its code, keeping its charter version", async () => {
    const payload: SessionBoundV2Payload = {
      generation: 1,
      enrolmentCode: made(enrolmentCodeId("code-1")),
      charterVersion: 4,
    };
    const v2: SessionBoundV2 = { ...bound("position-1", 1), v: 2, payload };
    await world.given(created("position-1"), v2);

    const { state } = (await world.loadPosition(id("position-1"))).model;

    expect(state.status === "bound" && state.session).toEqual({
      generation: 1,
      boundAt: 600,
      bindingPlace: { sequence: 2 },
      boundBy: { kind: "enrolment_code", id: "code-1" },
      charterVersion: 4,
    });
    expect(Position.events.parse({ type: v2.type, v: v2.v, payload: v2.payload })).toEqual({
      type: "SessionBound",
      v: 4,
      payload: { generation: 1, boundBy: { kind: "enrolment_code", id: "code-1" }, charterVersion: 4 },
    });
  });

  it("upcasts version 1 and version 2 alone: neither invents a field", () => {
    const code = made(enrolmentCodeId("code-1"));
    const fromV1 = upcastSessionBoundV2(upcastSessionBoundV1({ generation: 2, enrolmentCode: code }));
    expect(fromV1).toEqual({ generation: 2, boundBy: { kind: "enrolment_code", id: "code-1" } });
    expect(Object.hasOwn(fromV1, "charterVersion")).toBe(false);
    expect(upcastSessionBoundV2({ generation: 3, enrolmentCode: code, charterVersion: 2 })).toEqual({
      generation: 3,
      boundBy: { kind: "enrolment_code", id: "code-1" },
      charterVersion: 2,
    });
  });

  it("binds after a version 1 binding with the next generation, recording a charter version again", () => {
    // Stored at version 1, so the load's schema upcasts it.
    const upcast: SessionBoundV1 = {
      ...bound("position-1", 1),
      v: 1,
      payload: { generation: 1, enrolmentCode: made(enrolmentCodeId("code-1")) },
    };
    const position = Position.fromEvents(stored([created("position-1"), upcast]));

    const decided = position.bind(bind("code-2"), at(6_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 2, boundBy: { kind: "enrolment_code", id: "code-2" }, charterVersion: 1 },
    ]);
  });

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

/** A PositionVersionApplied as a later apply would have recorded it. */
function versionApplied(position: string, topologyVersion: number): PositionVersionApplied {
  return {
    type: "PositionVersionApplied",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(700)),
    commandId: command(`reapply-${topologyVersion}`),
    payload: { topologyVersion },
  };
}

function applyVersion(topologyVersion: number): ApplyPositionVersion {
  return { commandId: command("reapply"), position: id("position-1"), topologyVersion };
}

describe("deciding an apply that carries a position to a new version", () => {
  it("records the version, asserted by the control plane", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    expect(position.applyVersion(applyVersion(2), at(7_000))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionVersionApplied",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 7_000,
          commandId: "reapply",
          payload: { topologyVersion: 2 },
        },
      ],
    });
  });

  it("carries a bound position too, and records only the version and cause, whatever else the command carries", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    // A key beyond the command's type, as a caller's object may carry: the event's schema is strict.
    const command_ = { ...applyVersion(3), key: "payments/other" };

    const decided = position.applyVersion(command_, at(7_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([{ topologyVersion: 3 }]);
  });

  it("refuses a version at or below the position's own with position_version_not_later, and takes the next one", () => {
    const position = Position.fromEvents(stored([created("position-1", { topologyVersion: 2 })]));

    expect([1, 2, 3].map((version) => position.applyVersion(applyVersion(version), at(7_000)).ok)).toEqual([
      false,
      false,
      true,
    ]);
    expect(position.applyVersion(applyVersion(2), at(7_000))).toEqual({
      ok: false,
      error: { code: "position_version_not_later" },
    });
  });

  it("refuses a position never created with position_unknown", () => {
    expect(Position.fromEvents([]).applyVersion(applyVersion(2), at(7_000))).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
  });

  it("throws when it would record an event its own schema refuses, such as a fraction", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    expect(() => position.applyVersion(applyVersion(2.5), at(7_000))).toThrow(
      /ApplyPositionVersion decided an event its own schema refuses/,
    );
  });
});

describe("replaying an apply that carried a position to a new version", () => {
  it("gives a created position the version, keeping its key, team and role", () => {
    const position = Position.fromEvents(stored([created("position-1"), versionApplied("position-1", 2)]));

    expect(position.state).toEqual({
      status: "created",
      ...created("position-1", { topologyVersion: 2 }).payload,
      origin: APPLY,
    });
  });

  it("gives a bound position the version and keeps its session, whose binding keeps the charter version it recorded", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), versionApplied("position-1", 2)]),
    );

    expect(position.state).toEqual({
      status: "bound",
      ...created("position-1", { topologyVersion: 2 }).payload,
      origin: APPLY,
      session: { ...bound("position-1", 1).payload, bindingPlace: { sequence: 2 }, boundAt: 600 },
    });
    expect(position.admits(1)).toBe(true);
  });

  it("has a session bound after it record the new version as its charter's", () => {
    const position = Position.fromEvents(stored([created("position-1"), versionApplied("position-1", 2)]));

    const decided = position.bind(bind("code-1"), at(8_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 1, boundBy: { kind: "enrolment_code", id: "code-1" }, charterVersion: 2 },
    ]);
  });

  it("takes a version more than one past its own: the fold refuses only one that does not move the position forward", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), versionApplied("position-1", 2), versionApplied("position-1", 5)]),
    );

    expect(position.state.status !== "absent" && position.state.topologyVersion).toBe(5);
  });

  it("throws on one that follows no creation", () => {
    expect(() => Position.fromEvents(stored([versionApplied("position-1", 2)]))).toThrow(
      /PositionVersionApplied cannot follow a position that is absent, in position\/position-1 at stream version 1/,
    );
  });

  it("throws on one naming a version at or below the position's own, since an apply only moves a position forward", () => {
    const cases = [
      {
        events: [created("position-1"), versionApplied("position-1", 1)],
        message: /version 1 to a position at version 1/,
      },
      {
        events: [created("position-1", { topologyVersion: 3 }), versionApplied("position-1", 2)],
        message: /version 2 to a position at version 3/,
      },
      {
        events: [created("position-1"), versionApplied("position-1", 2), versionApplied("position-1", 2)],
        message: /version 2 to a position at version 2, in position\/position-1 at stream version 3/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(message);
    }
  });

  it("throws on one its schema refuses: version 0, a fraction, a missing or unknown key, an unknown version", async () => {
    const event = versionApplied("position-1", 2);
    const refused = [
      { ...event, payload: { topologyVersion: 0 } },
      { ...event, payload: { topologyVersion: 2.5 } },
      { ...event, payload: { topologyVersion: "2" } },
      { ...event, payload: {} },
      { ...event, payload: { topologyVersion: 2, topology: "build" } },
      { ...event, v: 2 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(created("position-1"), raw);
        await expect(each.loadPosition(id("position-1"))).rejects.toThrow(
          /Event PositionVersionApplied v[12] in position\/position-1 at stream version 2 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});

/** A CharterHandedOver as an earlier fetch of the charter would have recorded it. */
function handedOver(position: string, generation: number, charterVersion: number): CharterHandedOver {
  return {
    type: "CharterHandedOver",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(800)),
    commandId: command(`charter-${generation}-${charterVersion}`),
    payload: { generation, charterVersion },
  };
}

function handOver(generation: number): HandOverCharter {
  return { commandId: command("charter"), position: id("position-1"), generation };
}

describe("deciding a charter's handover", () => {
  it("records the current session's generation and the version of the topology the position is at, asserted by the control plane", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), versionApplied("position-1", 3)]),
    );

    expect(position.handOverCharter(handOver(1), at(9_000))).toEqual({
      ok: true,
      value: [
        {
          type: "CharterHandedOver",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 9_000,
          commandId: "charter",
          payload: { generation: 1, charterVersion: 3 },
        },
      ],
    });
  });

  it("hands over the charter its binding gave, again, while the topology has not moved", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    const decided = position.handOverCharter(handOver(1), at(9_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([{ generation: 1, charterVersion: 1 }]);
  });

  it("records only the generation and the version, whatever else the command carries", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    // A key beyond the command's type, as a caller's object may carry: the event's schema is strict.
    const command_ = { ...handOver(1), charterVersion: 7 };

    const decided = position.handOverCharter(command_, at(9_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([{ generation: 1, charterVersion: 1 }]);
  });

  it("refuses a session that is not the current one with charter_session_not_current: an earlier generation, one never bound, and any while none is bound", () => {
    const replaced = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2)]),
    );
    const unbound = Position.fromEvents(stored([created("position-1")]));
    const refused = { ok: false, error: { code: "charter_session_not_current" } };

    expect(replaced.handOverCharter(handOver(1), at(9_000))).toEqual(refused);
    expect(replaced.handOverCharter(handOver(3), at(9_000))).toEqual(refused);
    expect(unbound.handOverCharter(handOver(1), at(9_000))).toEqual(refused);
    expect(replaced.handOverCharter(handOver(2), at(9_000)).ok).toBe(true);
  });

  it("refuses a position never created with position_unknown", () => {
    expect(Position.fromEvents([]).handOverCharter(handOver(1), at(9_000))).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
  });
});

describe("the last charter handed over to a session", () => {
  it("is the version its binding records, from SessionBound alone, since report-in is the first handover", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), versionApplied("position-1", 2)]),
    );

    expect(position.lastCharterVersion()).toBe(1);
  });

  it("is the version of a later CharterHandedOver when there is one, and of the last of several", () => {
    const once = Position.fromEvents(
      stored([
        created("position-1"),
        bound("position-1", 1),
        versionApplied("position-1", 2),
        handedOver("position-1", 1, 2),
      ]),
    );
    const twice = Position.fromEvents(
      stored([
        created("position-1"),
        bound("position-1", 1),
        versionApplied("position-1", 2),
        handedOver("position-1", 1, 2),
        versionApplied("position-1", 4),
        handedOver("position-1", 1, 4),
      ]),
    );

    expect(once.lastCharterVersion()).toBe(2);
    expect(twice.lastCharterVersion()).toBe(4);
  });

  it("is the new binding's after a later binding, not a handover to the session it replaced", () => {
    const position = Position.fromEvents(
      stored([
        created("position-1"),
        bound("position-1", 1),
        versionApplied("position-1", 2),
        handedOver("position-1", 1, 2),
        versionApplied("position-1", 3),
        { ...bound("position-1", 2), payload: { ...bound("position-1", 2).payload, charterVersion: 3 } },
      ]),
    );

    expect(position.lastCharterVersion()).toBe(3);
    expect(position.state.status === "bound" && Object.hasOwn(position.state.session, "charterHandedOver")).toBe(false);
  });

  it("is absent for a binding recorded as version 1, given no charter, until a charter is handed over", async () => {
    const payload: SessionBoundV1Payload = { generation: 1, enrolmentCode: made(enrolmentCodeId("code-1")) };
    const v1: SessionBoundV1 = { ...bound("position-1", 1), v: 1, payload };
    await world.given(created("position-1"), v1);

    expect((await world.loadPosition(id("position-1"))).model.lastCharterVersion()).toBeUndefined();

    await world.given(handedOver("position-1", 1, 1));

    expect((await world.loadPosition(id("position-1"))).model.lastCharterVersion()).toBe(1);
  });

  it("is absent for a position with no session, and one never created", () => {
    expect(Position.fromEvents(stored([created("position-1")])).lastCharterVersion()).toBeUndefined();
    expect(Position.fromEvents([]).lastCharterVersion()).toBeUndefined();
  });
});

describe("replaying a charter's handover", () => {
  it("keeps the session bound and admitted, holding the version handed over beside what its binding recorded", () => {
    const position = Position.fromEvents(
      stored([
        created("position-1"),
        bound("position-1", 1),
        versionApplied("position-1", 2),
        handedOver("position-1", 1, 2),
      ]),
    );

    expect(position.state).toEqual({
      status: "bound",
      ...created("position-1", { topologyVersion: 2 }).payload,
      origin: APPLY,
      session: {
        ...bound("position-1", 1).payload,
        bindingPlace: { sequence: 2 },
        boundAt: 600,
        charterHandedOver: 2,
        handoverSequence: 4,
      },
    });
    expect(position.admits(1)).toBe(true);
  });

  it("throws on one that follows no binding: a position absent or with no session", () => {
    expect(() => Position.fromEvents(stored([handedOver("position-1", 1, 1)]))).toThrow(
      /CharterHandedOver cannot follow a position that is absent, in position\/position-1 at stream version 1/,
    );
    expect(() => Position.fromEvents(stored([created("position-1"), handedOver("position-1", 1, 1)]))).toThrow(
      /CharterHandedOver cannot follow a position that is created, in position\/position-1 at stream version 2/,
    );
  });

  it("throws on one for a session other than the one bound, since only the current session is handed a charter", () => {
    const cases = [
      [created("position-1"), bound("position-1", 1), handedOver("position-1", 2, 1)],
      [created("position-1"), bound("position-1", 1), bound("position-1", 2), handedOver("position-1", 1, 1)],
    ];
    for (const events of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(
        /CharterHandedOver gives generation \d to a session of generation \d/,
      );
    }
  });

  it("throws on one naming a version other than the position's, since a handover gives the charter at the version the position is at", () => {
    const cases = [
      {
        events: [created("position-1"), bound("position-1", 1), handedOver("position-1", 1, 2)],
        message:
          /CharterHandedOver gives version 2 of a position at version 1, in position\/position-1 at stream version 3/,
      },
      {
        events: [
          created("position-1"),
          bound("position-1", 1),
          versionApplied("position-1", 3),
          handedOver("position-1", 1, 2),
        ],
        message: /version 2 of a position at version 3/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(message);
    }
  });

  it("throws on one its schema refuses: generation or version 0, a fraction, a missing or unknown key, an unknown version", async () => {
    const event = handedOver("position-1", 1, 1);
    const refused = [
      { ...event, payload: { generation: 0, charterVersion: 1 } },
      { ...event, payload: { generation: 1, charterVersion: 0 } },
      { ...event, payload: { generation: 1.5, charterVersion: 1 } },
      { ...event, payload: { generation: 1, charterVersion: 1.5 } },
      { ...event, payload: { generation: 1, charterVersion: "1" } },
      { ...event, payload: { generation: 1 } },
      { ...event, payload: { charterVersion: 1 } },
      { ...event, payload: { generation: 1, charterVersion: 1, topology: "build" } },
      { ...event, v: 2 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(created("position-1"), bound("position-1", 1), raw);
        await expect(each.loadPosition(id("position-1"))).rejects.toThrow(
          /Event CharterHandedOver v[12] in position\/position-1 at stream version 3 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});

/** A PositionRetired as an earlier re-apply would have recorded it. */
function retired(position: string, topologyVersion: number): PositionRetired {
  return {
    type: "PositionRetired",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(900)),
    commandId: command(`retire-${topologyVersion}`),
    payload: { topologyVersion },
  };
}

function retire(topologyVersion: number): RetirePosition {
  return { commandId: command("retire"), position: id("position-1"), topologyVersion };
}

describe("deciding a retirement", () => {
  it("records the version that retires the position, asserted by the control plane", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    expect(position.retire(retire(2), at(9_000))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionRetired",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 9_000,
          commandId: "retire",
          payload: { ended: { by: "apply" }, topologyVersion: 2 },
        },
      ],
    });
  });

  it("records only the version and cause, whatever else the command carries", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    // A key beyond the command's type, as a caller's object may carry: the event's schema is strict.
    const command_ = { ...retire(2), key: "payments/lead" };

    const decided = position.retire(command_, at(9_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { topologyVersion: 2, ended: { by: "apply" } },
    ]);
  });

  it("retires a position carried to later versions, by a version past the last it holds", () => {
    const position = Position.fromEvents(stored([created("position-1"), versionApplied("position-1", 3)]));

    expect([3, 4].map((version) => position.retire(retire(version), at(9_000)).ok)).toEqual([false, true]);
  });

  it("refuses a version at or below the position's own with position_version_not_later, and takes the next one", () => {
    const position = Position.fromEvents(stored([created("position-1", { topologyVersion: 2 })]));

    expect([1, 2, 3].map((version) => position.retire(retire(version), at(9_000)).ok)).toEqual([false, false, true]);
    expect(position.retire(retire(2), at(9_000))).toEqual({
      ok: false,
      error: { code: "position_version_not_later" },
    });
  });

  it("refuses a position with a session bound with position_session_bound, a session replaced included", () => {
    for (const events of [
      [created("position-1"), bound("position-1", 1)],
      [created("position-1"), bound("position-1", 1), bound("position-1", 2)],
    ]) {
      expect(Position.fromEvents(stored(events)).retire(retire(2), at(9_000))).toEqual({
        ok: false,
        error: { code: "position_session_bound" },
      });
    }
  });

  it("refuses a position already retired with position_retired, at any version", () => {
    const position = Position.fromEvents(stored([created("position-1"), retired("position-1", 2)]));

    for (const version of [2, 3]) {
      expect(position.retire(retire(version), at(9_000))).toEqual({ ok: false, error: { code: "position_retired" } });
    }
  });

  it("refuses a position never created with position_unknown", () => {
    expect(Position.fromEvents([]).retire(retire(2), at(9_000))).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
  });

  it("throws when it would record an event its own schema refuses, such as a fraction", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    expect(() => position.retire(retire(2.5), at(9_000))).toThrow(
      /RetirePosition decided an event its own schema refuses/,
    );
  });
});

describe("a retired position", () => {
  const position = (): Position =>
    Position.fromEvents(stored([created("position-1", { topologyVersion: 2 }), retired("position-1", 3)]));

  it("keeps what it was: its topology, the last version it held, its key, team and role, and the version that retired it", () => {
    expect(position().state).toEqual({
      status: "retired",
      ...created("position-1", { topologyVersion: 2 }).payload,
      origin: APPLY,
      retiredBy: "apply",
      retiredIn: 3,
    });
  });

  it("refuses a binding, a later version and a charter's handover with position_retired", () => {
    const retiredPosition = position();

    expect([
      retiredPosition.bind(bind("code-1"), at(9_500)),
      retiredPosition.applyVersion(applyVersion(4), at(9_500)),
      retiredPosition.handOverCharter(handOver(1), at(9_500)),
    ]).toEqual([
      { ok: false, error: { code: "position_retired" } },
      { ok: false, error: { code: "position_retired" } },
      { ok: false, error: { code: "position_retired" } },
    ]);
  });

  it("is not created again", () => {
    const creation: CreatePosition = {
      commandId: command("create"),
      position: id("position-1"),
      ...created("position-1").payload,
    };

    expect(position().create(creation, at(9_500))).toEqual({ ok: false, error: { code: "position_already_created" } });
  });

  it("admits no session token, has every generation unbound and no charter handed over", () => {
    const retiredPosition = position();

    expect([0, 1, 2].map((generation) => retiredPosition.admits(generation))).toEqual([false, false, false]);
    expect([0, 1, 2].map((generation) => retiredPosition.standing(generation))).toEqual([
      "unbound",
      "unbound",
      "unbound",
    ]);
    expect(retiredPosition.lastCharterVersion()).toBeUndefined();
  });
});

describe("replaying a retirement", () => {
  it("throws on one that follows no creation, a session bound or a retirement", () => {
    const cases = [
      {
        events: [retired("position-1", 2)],
        message: /a position that is absent, in position\/position-1 at stream version 1/,
      },
      {
        events: [created("position-1"), bound("position-1", 1), retired("position-1", 2)],
        message: /a position that is bound/,
      },
      {
        events: [created("position-1"), retired("position-1", 2), retired("position-1", 3)],
        message: /a position that is retired, in position\/position-1 at stream version 3/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(
        new RegExp(`PositionRetired cannot follow ${message.source}`),
      );
    }
  });

  it("throws on one naming a version at or below the position's own, since an apply only moves a position forward", () => {
    const cases = [
      { events: [created("position-1"), retired("position-1", 1)], message: /version 1 to a position at version 1/ },
      {
        events: [created("position-1"), versionApplied("position-1", 3), retired("position-1", 2)],
        message: /version 2 to a position at version 3, in position\/position-1 at stream version 3/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(new RegExp(`PositionRetired gives ${message.source}`));
    }
  });

  it("throws on every event after it, since nothing is decided for a retired position", () => {
    const cases = [
      { event: created("position-1"), type: "PositionCreated" },
      { event: bound("position-1", 1), type: "SessionBound" },
      { event: versionApplied("position-1", 3), type: "PositionVersionApplied" },
      { event: handedOver("position-1", 1, 1), type: "CharterHandedOver" },
    ];
    for (const { event, type } of cases) {
      expect(() => Position.fromEvents(stored([created("position-1"), retired("position-1", 2), event]))).toThrow(
        new RegExp(`${type} cannot follow a position that is retired, in position/position-1 at stream version 3`),
      );
    }
  });

  it("throws on one its schema refuses: version 0, a fraction, a missing or unknown key, an unknown version", async () => {
    const event = retired("position-1", 2);
    const refused = [
      { ...event, payload: { topologyVersion: 0 } },
      { ...event, payload: { topologyVersion: 2.5 } },
      { ...event, payload: { topologyVersion: "2" } },
      { ...event, payload: {} },
      { ...event, payload: { topologyVersion: 2, key: "payments/lead" } },
      { ...event, v: 2 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(created("position-1"), raw);
        await expect(each.loadPosition(id("position-1"))).rejects.toThrow(
          /Event PositionRetired v[12] in position\/position-1 at stream version 2 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});

/** A PositionDrainApplied as an earlier re-apply would have recorded it. */
function drained(position: string, topologyVersion: number, generation: number): PositionDrainApplied {
  return {
    type: "PositionDrainApplied",
    v: 2,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(950)),
    commandId: command(`drain-${topologyVersion}`),
    payload: { topologyVersion, generation },
  };
}

function drain(topologyVersion: number): DrainPosition {
  return { commandId: command("drain"), position: id("position-1"), topologyVersion };
}

describe("deciding a drain", () => {
  it("records the version that removes the position's key and the bound session's generation, asserted by the control plane", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    expect(position.drain(drain(2), at(9_000))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionDrainApplied",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 9_000,
          commandId: "drain",
          payload: { topologyVersion: 2, generation: 1 },
        },
      ],
    });
  });

  it("records the generation of the session bound now, the latest of several", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2)]),
    );

    const decided = position.drain(drain(2), at(9_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([{ topologyVersion: 2, generation: 2 }]);
  });

  it("records only the version and the generation, whatever else the command carries", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    // Keys beyond the command's type, as a caller's object may carry: the event's schema is strict, and the
    // generation is the bound session's, never one the command names.
    const command_ = { ...drain(2), generation: 7, key: "payments/lead", drainEndsBy: 5 };

    const decided = position.drain(command_, at(9_000));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([{ topologyVersion: 2, generation: 1 }]);
  });

  it("records the last instant the drain may run, the call's time plus the limit, when the command gives one", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    const decided = position.drain({ ...drain(2), limit: made(duration(60_000)) }, at(9_000));

    expect(decided.ok && decided.value.map((event) => [event.v, event.payload])).toEqual([
      [2, { topologyVersion: 2, generation: 1, drainEndsBy: 69_000 }],
    ]);
  });

  it("records a limit of none as a drain that may run only at the call's time, and no limit as no key at all", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    const none = position.drain({ ...drain(2), limit: made(duration(0)) }, at(9_000));
    const unlimited = position.drain(drain(2), at(9_000));

    expect(none.ok && none.value.map((event) => event.payload)).toEqual([
      { topologyVersion: 2, generation: 1, drainEndsBy: 9_000 },
    ]);
    const [event] = unlimited.ok ? unlimited.value : [];
    expect(event !== undefined && Object.hasOwn(event.payload, "drainEndsBy")).toBe(false);
  });

  it("refuses a version at or below the position's own with position_version_not_later, and takes the next one", () => {
    const position = Position.fromEvents(
      stored([created("position-1", { topologyVersion: 2 }), bound("position-1", 1)]),
    );

    expect([1, 2, 3].map((version) => position.drain(drain(version), at(9_000)).ok)).toEqual([false, false, true]);
    expect(position.drain(drain(2), at(9_000))).toEqual({
      ok: false,
      error: { code: "position_version_not_later" },
    });
  });

  it("refuses a position with no session bound with position_session_not_bound, since an apply retires such a key", () => {
    const position = Position.fromEvents(stored([created("position-1")]));

    expect(position.drain(drain(2), at(9_000))).toEqual({ ok: false, error: { code: "position_session_not_bound" } });
  });

  it("refuses a position already draining with position_draining, at any version", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), drained("position-1", 2, 1)]),
    );

    for (const version of [2, 3]) {
      expect(position.drain(drain(version), at(9_000))).toEqual({ ok: false, error: { code: "position_draining" } });
    }
  });

  it("refuses a retired position with position_retired", () => {
    const position = Position.fromEvents(stored([created("position-1"), retired("position-1", 2)]));

    expect(position.drain(drain(3), at(9_000))).toEqual({ ok: false, error: { code: "position_retired" } });
  });

  it("refuses a position never created with position_unknown", () => {
    expect(Position.fromEvents([]).drain(drain(2), at(9_000))).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
  });

  it("throws when it would record an event its own schema refuses, such as a fraction", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    expect(() => position.drain(drain(2.5), at(9_000))).toThrow(
      /DrainPosition decided an event its own schema refuses/,
    );
  });
});

describe("a draining position", () => {
  const position = (): Position =>
    Position.fromEvents(
      stored([
        created("position-1", { topologyVersion: 2 }),
        bound("position-1", 1),
        bound("position-1", 2),
        drained("position-1", 3, 2),
      ]),
    );

  it("keeps all a bound one holds, its session included, at the last version it held, with the version that began the drain", () => {
    expect(position().state).toEqual({
      status: "draining",
      ...created("position-1", { topologyVersion: 2 }).payload,
      origin: APPLY,
      session: {
        ...bound("position-1", 2).payload,
        bindingPlace: { sequence: 3, previous: { sequence: 2 } },
        boundAt: 600,
      },
      drainAppliedIn: 3,
    });
  });

  it("holds the last instant the drain may run beside it, when its apply gave a limit, and none when it gave none", () => {
    const limited = drained("position-1", 3, 2);
    const withLimit = Position.fromEvents(
      stored([
        created("position-1", { topologyVersion: 2 }),
        bound("position-1", 1),
        bound("position-1", 2),
        { ...limited, payload: { ...limited.payload, drainEndsBy: made(instant(70_000)) } },
      ]),
    );

    expect(withLimit.state).toEqual({ ...position().state, drainEndsBy: 70_000 });
    expect(Object.hasOwn(position().state, "drainEndsBy")).toBe(false);
  });

  it("upcasts a version 1 drain alone, inventing no limit", () => {
    const upcast = upcastPositionDrainAppliedV1({ topologyVersion: 3, generation: 2 });

    expect(upcast).toEqual({ topologyVersion: 3, generation: 2 });
    expect(Object.hasOwn(upcast, "drainEndsBy")).toBe(false);
  });

  it("is the same when its drain was recorded by version 1, which could hold no limit", async () => {
    const world = topologyWorld();
    try {
      const { v: _v, ...earlier } = drained("position-1", 3, 2);
      await world.given(created("position-1", { topologyVersion: 2 }), bound("position-1", 1), bound("position-1", 2), {
        ...earlier,
        v: 1,
      });

      const { state } = (await world.loadPosition(id("position-1"))).model;

      expect(state).toEqual(position().state);
      expect(Object.hasOwn(state, "drainEndsBy")).toBe(false);
    } finally {
      world.dispose();
    }
  });

  it("refuses a binding, a later version and a retirement with position_draining", () => {
    const draining = position();

    expect([
      draining.bind(bind("code-3"), at(9_500)),
      draining.applyVersion(applyVersion(4), at(9_500)),
      draining.retire(retire(4), at(9_500)),
    ]).toEqual([
      { ok: false, error: { code: "position_draining" } },
      { ok: false, error: { code: "position_draining" } },
      { ok: false, error: { code: "position_draining" } },
    ]);
  });

  it("is not created again", () => {
    const creation: CreatePosition = {
      commandId: command("create"),
      position: id("position-1"),
      ...created("position-1").payload,
    };

    expect(position().create(creation, at(9_500))).toEqual({ ok: false, error: { code: "position_already_created" } });
  });

  it("hands its session the charter at the version it last held, and refuses any other session", () => {
    const draining = position();

    const decided = draining.handOverCharter(handOver(2), at(9_500));

    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([{ generation: 2, charterVersion: 2 }]);
    for (const generation of [1, 3]) {
      expect(draining.handOverCharter(handOver(generation), at(9_500))).toEqual({
        ok: false,
        error: { code: "charter_session_not_current" },
      });
    }
  });

  it("still has its session current, which holds it until the drain ends, and every earlier one replaced", () => {
    const draining = position();

    expect([1, 2, 3].map((generation) => draining.standing(generation))).toEqual(["replaced", "current", "unbound"]);
    expect([1, 2, 3].map((generation) => draining.admits(generation))).toEqual([false, true, false]);
    expect(draining.lastCharterVersion()).toBe(1);
  });
});

describe("replaying a drain", () => {
  it("throws on one that follows no session bound: a position absent, created, retired or draining already", () => {
    const cases = [
      { events: [drained("position-1", 2, 1)], status: "absent", streamVersion: 1 },
      { events: [created("position-1"), drained("position-1", 2, 1)], status: "created", streamVersion: 2 },
      {
        events: [created("position-1"), retired("position-1", 2), drained("position-1", 3, 1)],
        status: "retired",
        streamVersion: 3,
      },
      {
        events: [
          created("position-1"),
          bound("position-1", 1),
          drained("position-1", 2, 1),
          drained("position-1", 3, 1),
        ],
        status: "draining",
        streamVersion: 4,
      },
    ];
    for (const { events, status, streamVersion } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(
        new RegExp(
          `PositionDrainApplied cannot follow a position that is ${status}, in position/position-1 at stream version ${streamVersion}`,
        ),
      );
    }
  });

  it("throws on one naming a version at or below the position's own, since an apply only moves a position forward", () => {
    const cases = [
      {
        events: [created("position-1"), bound("position-1", 1), drained("position-1", 1, 1)],
        message: /version 1 to a position at version 1, in position\/position-1 at stream version 3/,
      },
      {
        events: [
          created("position-1"),
          bound("position-1", 1),
          versionApplied("position-1", 3),
          drained("position-1", 2, 1),
        ],
        message: /version 2 to a position at version 3/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(
        new RegExp(`PositionDrainApplied gives ${message.source}`),
      );
    }
  });

  it("throws on one for a session other than the one bound: a later generation, or one a later binding replaced", () => {
    const cases = [
      {
        events: [created("position-1"), bound("position-1", 1), drained("position-1", 2, 2)],
        message: /generation 2 to a session of generation 1, in position\/position-1 at stream version 3/,
      },
      {
        events: [created("position-1"), bound("position-1", 1), bound("position-1", 2), drained("position-1", 2, 1)],
        message: /generation 1 to a session of generation 2/,
      },
    ];
    for (const { events, message } of cases) {
      expect(() => Position.fromEvents(stored(events))).toThrow(
        new RegExp(`PositionDrainApplied gives ${message.source}`),
      );
    }
  });

  it("keeps folding a charter's handover after it, at the position's own version, for the session bound", () => {
    const position = Position.fromEvents(
      stored([
        created("position-1"),
        bound("position-1", 1),
        versionApplied("position-1", 2),
        drained("position-1", 3, 1),
        handedOver("position-1", 1, 2),
      ]),
    );

    expect(position.state).toEqual({
      status: "draining",
      ...created("position-1", { topologyVersion: 2 }).payload,
      origin: APPLY,
      session: {
        ...bound("position-1", 1).payload,
        bindingPlace: { sequence: 2 },
        boundAt: 600,
        charterHandedOver: 2,
        handoverSequence: 5,
      },
      drainAppliedIn: 3,
    });
    expect(position.lastCharterVersion()).toBe(2);
  });

  it("throws on a charter's handover after it for another session, or at the version that began the drain", () => {
    const cases = [
      { event: handedOver("position-1", 2, 1), message: /generation 2 to a session of generation 1/ },
      { event: handedOver("position-1", 1, 2), message: /version 2 of a position at version 1/ },
    ];
    for (const { event, message } of cases) {
      expect(() =>
        Position.fromEvents(
          stored([created("position-1"), bound("position-1", 1), drained("position-1", 2, 1), event]),
        ),
      ).toThrow(new RegExp(`CharterHandedOver gives ${message.source}`));
    }
  });

  // A retirement after a drain ends it, at the version that began it; "replaying a drain's end" tests that.
  it("throws on a binding or a later version after it, which the decisions refuse first", () => {
    const cases = [
      { event: bound("position-1", 2), type: "SessionBound" },
      { event: versionApplied("position-1", 3), type: "PositionVersionApplied" },
    ];
    for (const { event, type } of cases) {
      expect(() =>
        Position.fromEvents(
          stored([created("position-1"), bound("position-1", 1), drained("position-1", 2, 1), event]),
        ),
      ).toThrow(
        new RegExp(`${type} cannot follow a position that is draining, in position/position-1 at stream version 4`),
      );
    }
  });

  it("throws on one its schema refuses: version or generation 0, a fraction, a missing or unknown key, an unknown version", async () => {
    const event = drained("position-1", 2, 1);
    const refused = [
      { ...event, payload: { topologyVersion: 0, generation: 1 } },
      { ...event, payload: { topologyVersion: 2, generation: 0 } },
      { ...event, payload: { topologyVersion: 2.5, generation: 1 } },
      { ...event, payload: { topologyVersion: 2, generation: 1.5 } },
      { ...event, payload: { topologyVersion: "2", generation: 1 } },
      { ...event, payload: { topologyVersion: 2 } },
      { ...event, payload: { generation: 1 } },
      { ...event, payload: { topologyVersion: 2, generation: 1, key: "payments/lead" } },
      { ...event, payload: { topologyVersion: 2, generation: 1, drainEndsBy: 1.5 } },
      { ...event, payload: { topologyVersion: 2, generation: 1, drainEndsBy: "70000" } },
      { ...event, payload: { topologyVersion: 2, generation: 1, drainEndsBy: null } },
      { ...event, payload: { topologyVersion: 2, generation: 1, drainEndsBy: Number.MAX_SAFE_INTEGER + 2 } },
      // Version 1 could hold no limit, so a version 1 drain that carries one is refused, not upcast.
      { ...event, v: 1, payload: { topologyVersion: 2, generation: 1, drainEndsBy: 70_000 } },
      { ...event, v: 1, payload: { topologyVersion: 0, generation: 1 } },
      { ...event, v: 3 },
    ];
    for (const raw of refused) {
      const each = topologyWorld();
      try {
        await each.given(created("position-1"), bound("position-1", 1), raw);
        await expect(each.loadPosition(id("position-1"))).rejects.toThrow(
          /Event PositionDrainApplied v[123] in position\/position-1 at stream version 3 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});

/** A PositionHandOverDeclared as an earlier hand-over would have recorded it. */
function declared(position: string, generation: number): PositionHandOverDeclared {
  return {
    type: "PositionHandOverDeclared",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "position", id: position },
    occurredAt: made(instant(960)),
    commandId: command("hand-over"),
    payload: { generation },
  };
}

/** A position created at version 2, bound twice and drained by version 3 for its second session. */
const draining = (): Position =>
  Position.fromEvents(
    stored([
      created("position-1", { topologyVersion: 2 }),
      bound("position-1", 1),
      bound("position-1", 2),
      drained("position-1", 3, 2),
    ]),
  );

describe("deciding a hand-over", () => {
  it("records the draining session's declaration, asserted by the position, then the retirement that ends the drain at the version that began it, asserted by the control plane", () => {
    const decided = draining().declareHandOver(
      { commandId: command("hand-over"), position: id("position-1"), generation: 2 },
      at(1_000),
    );

    expect(decided).toEqual({
      ok: true,
      value: [
        {
          type: "PositionHandOverDeclared",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "position", id: "position-1" },
          occurredAt: 1_000,
          commandId: "hand-over",
          payload: { generation: 2 },
        },
        {
          type: "PositionRetired",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 1_000,
          commandId: "hand-over",
          payload: { ended: { by: "drain_end" }, topologyVersion: 3 },
        },
      ],
    });
  });

  it("refuses any session but the draining one: an earlier generation, one never bound, and a generation that is no whole number", () => {
    for (const generation of [1, 3, 0, 2.5]) {
      expect(
        draining().declareHandOver(
          { commandId: command("hand-over"), position: id("position-1"), generation },
          at(1_000),
        ),
      ).toEqual({ ok: false, error: { code: "hand_over_session_not_current" } });
    }
  });

  it("refuses a position that is not draining, and one whose drain has ended as retired", () => {
    const positions: readonly (readonly [readonly PositionWrittenEvent[], string])[] = [
      [[], "position_not_draining"],
      [[created("position-1")], "position_not_draining"],
      [[created("position-1"), bound("position-1", 1)], "position_not_draining"],
      [[created("position-1"), retired("position-1", 2)], "position_retired"],
      [
        [
          created("position-1"),
          bound("position-1", 1),
          drained("position-1", 2, 1),
          declared("position-1", 1),
          retired("position-1", 2),
        ],
        "position_retired",
      ],
    ];
    for (const [events, code] of positions) {
      expect(
        Position.fromEvents(stored(events)).declareHandOver(
          { commandId: command("hand-over"), position: id("position-1"), generation: 1 },
          at(1_000),
        ),
      ).toEqual({ ok: false, error: { code } });
    }
  });
});

describe("deciding an owner's end of a drain", () => {
  it("records the retirement alone, at the version that began the drain, asserted by the owner", () => {
    const decided = draining().endDrain(
      { commandId: command("end-drain"), position: id("position-1"), endedBy: { kind: "person", id: "ada" } },
      at(1_000),
    );

    expect(decided).toEqual({
      ok: true,
      value: [
        {
          type: "PositionRetired",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "person", id: "ada" },
          occurredAt: 1_000,
          commandId: "end-drain",
          payload: { ended: { by: "drain_end" }, topologyVersion: 3 },
        },
      ],
    });
  });

  it("refuses a position that is not draining, and one whose drain has ended as retired", () => {
    const positions: readonly (readonly [readonly PositionWrittenEvent[], string])[] = [
      [[], "position_not_draining"],
      [[created("position-1")], "position_not_draining"],
      [[created("position-1"), bound("position-1", 1)], "position_not_draining"],
      [
        [created("position-1"), bound("position-1", 1), drained("position-1", 2, 1), retired("position-1", 2)],
        "position_retired",
      ],
    ];
    for (const [events, code] of positions) {
      expect(
        Position.fromEvents(stored(events)).endDrain(
          { commandId: command("end-drain"), position: id("position-1"), endedBy: { kind: "person", id: "ada" } },
          at(1_000),
        ),
      ).toEqual({ ok: false, error: { code } });
    }
  });

  it("copies the owner into the event field by field, so a key the command happened to carry never reaches it", () => {
    const endedBy = { kind: "person", id: "ada", session: "carried" } as const;
    const decided = draining().endDrain(
      { commandId: command("end-drain"), position: id("position-1"), endedBy },
      at(1_000),
    );
    if (!decided.ok) throw new Error(decided.error.code);
    expect(Object.keys(decided.value[0]?.assertedBy ?? {})).toEqual(["kind", "id"]);
  });

  it("is still refused to an apply's retirement, which never ends a drain", () => {
    expect(draining().retire(retire(4), at(1_000))).toEqual({ ok: false, error: { code: "position_draining" } });
  });
});

function remove(topologyVersion: number, ending: RemovePosition["ending"]): RemovePosition {
  return {
    commandId: command("remove"),
    position: id("position-1"),
    topologyVersion,
    ending,
    appliedBy: { kind: "person", id: "ada" },
  };
}

describe("deciding a removal by an apply (#259)", () => {
  const ENDINGS = ["drain", "terminate"] as const;

  it("retires a position with no session bound, asserted by the control plane, however the apply ends it", () => {
    const position = Position.fromEvents(stored([created("position-1")]));
    for (const ending of ENDINGS) {
      expect(position.remove(remove(2, ending), at(9_000))).toEqual(
        position.retire({ ...retire(2), commandId: command("remove") }, at(9_000)),
      );
    }
    expect(position.remove(remove(2, "terminate"), at(9_000))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionRetired",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 9_000,
          commandId: "remove",
          payload: { ended: { by: "apply" }, topologyVersion: 2 },
        },
      ],
    });
  });

  it("drains a position with a session bound, recorded for that session, when the apply drains it", () => {
    const position = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), bound("position-1", 2)]),
    );

    expect(position.remove(remove(2, "drain"), at(9_000))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionDrainApplied",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 9_000,
          commandId: "remove",
          payload: { topologyVersion: 2, generation: 2 },
        },
      ],
    });
  });

  it("drains a position with a session bound and ends the drain at once, asserted by the owner who applied, when the apply terminates it", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));

    expect(position.remove(remove(2, "terminate"), at(9_000))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionDrainApplied",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 9_000,
          commandId: "remove",
          payload: { topologyVersion: 2, generation: 1 },
        },
        {
          type: "PositionRetired",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "person", id: "ada" },
          occurredAt: 9_000,
          commandId: "remove",
          payload: { ended: { by: "drain_end" }, topologyVersion: 2 },
        },
      ],
    });
  });

  it("leaves a terminated position retired by the owner's end of its drain, with its last session's generation", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));
    const decided = position.remove(remove(2, "terminate"), at(9_000));
    if (!decided.ok) throw new Error(decided.error.code);

    const after = Position.fromEvents(stored([created("position-1"), bound("position-1", 1), ...decided.value]));

    expect(after.state).toMatchObject({
      status: "retired",
      retiredBy: "drain_end",
      retiredIn: 2,
      lastGeneration: 1,
      drainEndedBy: "owner",
    });
  });

  it("copies the owner into the retirement field by field, so a key the command happened to carry never reaches it", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));
    const appliedBy = { kind: "person", id: "ada", session: "carried" } as const;

    const decided = position.remove({ ...remove(2, "terminate"), appliedBy }, at(9_000));

    if (!decided.ok) throw new Error(decided.error.code);
    expect(Object.keys(decided.value[1]?.assertedBy ?? {})).toEqual(["kind", "id"]);
  });

  it("gives a drain the limit the command carries, and a termination none, field by field (#297)", () => {
    const position = Position.fromEvents(stored([created("position-1"), bound("position-1", 1)]));
    for (const ending of ENDINGS) {
      const carrying = { ...remove(2, ending), limit: made(duration(3_600_000)), carried: "never" };

      const decided = position.remove(carrying, at(9_000));

      if (!decided.ok) throw new Error(decided.error.code);
      expect(decided.value[0]?.type).toBe("PositionDrainApplied");
      if (ending === "drain") {
        expect(decided.value[0]?.payload).toEqual({
          topologyVersion: 2,
          generation: 1,
          drainEndsBy: 9_000 + 3_600_000,
        });
      } else {
        // A termination ends the drain in the same command, so no limit is put on it.
        expect(decided.value[0]?.payload).toEqual({ topologyVersion: 2, generation: 1 });
        expect(Object.hasOwn(decided.value[0]?.payload ?? {}, "drainEndsBy")).toBe(false);
      }
    }
  });

  it("refuses a version at or below the position's own with position_version_not_later, for every state it takes", () => {
    const states: readonly (readonly PositionWrittenEvent[])[] = [
      [created("position-1", { topologyVersion: 2 })],
      [created("position-1", { topologyVersion: 2 }), bound("position-1", 1)],
    ];
    for (const events of states) {
      const position = Position.fromEvents(stored(events));
      for (const ending of ENDINGS) {
        expect([1, 2, 3].map((version) => position.remove(remove(version, ending), at(9_000)).ok)).toEqual([
          false,
          false,
          true,
        ]);
        expect(position.remove(remove(2, ending), at(9_000))).toEqual({
          ok: false,
          error: { code: "position_version_not_later" },
        });
      }
    }
  });

  it("refuses a position never created, retired or draining already, as a retirement does", () => {
    const positions: readonly (readonly [readonly PositionWrittenEvent[], string])[] = [
      [[], "position_unknown"],
      [[created("position-1"), retired("position-1", 2)], "position_retired"],
      [[created("position-1"), bound("position-1", 1), drained("position-1", 2, 1)], "position_draining"],
    ];
    for (const [events, code] of positions) {
      for (const ending of ENDINGS) {
        expect(Position.fromEvents(stored(events)).remove(remove(3, ending), at(9_000))).toEqual({
          ok: false,
          error: { code },
        });
      }
    }
  });
});

describe("why a retired position's uncollected mail goes back (#259)", () => {
  it("reads no reason while the position is not retired", () => {
    const positions: readonly (readonly PositionWrittenEvent[])[] = [
      [],
      [created("position-1")],
      [created("position-1"), bound("position-1", 1)],
      [created("position-1"), bound("position-1", 1), drained("position-1", 2, 1)],
    ];
    for (const events of positions) {
      expect(Position.fromEvents(stored(events)).returnReason()).toBeUndefined();
    }
  });

  it("reads hand_over or owner_ended for a drain's end, and no_session for a position an apply retired with no session", () => {
    const drainEnd = (handOver: boolean): Position =>
      Position.fromEvents(
        stored([
          created("position-1"),
          bound("position-1", 1),
          drained("position-1", 2, 1),
          ...(handOver ? [declared("position-1", 1)] : []),
          retired("position-1", 2),
        ]),
      );
    expect(drainEnd(true).returnReason()).toBe("hand_over");
    expect(drainEnd(false).returnReason()).toBe("owner_ended");
    expect(Position.fromEvents(stored([created("position-1"), retired("position-1", 2)])).returnReason()).toBe(
      "no_session",
    );
  });
});

describe("a position whose drain ended", () => {
  const ended = (by: "hand-over" | "owner"): Position =>
    Position.fromEvents(
      stored([
        created("position-1", { topologyVersion: 2 }),
        bound("position-1", 1),
        bound("position-1", 2),
        drained("position-1", 3, 2),
        ...(by === "hand-over" ? [declared("position-1", 2)] : []),
        retired("position-1", 3),
      ]),
    );

  it("is retired at the version that began the drain, keeps the last version it held and its last session's generation, and has no session, whichever way the drain ended", () => {
    for (const by of ["hand-over", "owner"] as const) {
      expect(ended(by).state).toMatchObject({
        status: "retired",
        topologyVersion: 2,
        retiredBy: "drain_end",
        retiredIn: 3,
        lastGeneration: 2,
        drainEndedBy: by === "hand-over" ? "hand_over" : "owner",
      });
      expect(Object.hasOwn(ended(by).state, "session")).toBe(false);
      expect(ended(by).lastCharterVersion()).toBeUndefined();
      expect([1, 2, 3].map((generation) => ended(by).admits(generation))).toEqual([false, false, false]);
    }
  });

  it("reads its last session as retired, an earlier one as still replaced, and any other generation as unbound", () => {
    for (const by of ["hand-over", "owner"] as const) {
      expect([0, 1, 2, 3, 1.5, -2].map((generation) => ended(by).standing(generation))).toEqual([
        "unbound",
        "replaced",
        "retired",
        "unbound",
        "unbound",
        "unbound",
      ]);
    }
  });

  it("reads every generation as unbound when it was retired with no session", () => {
    const position = Position.fromEvents(stored([created("position-1"), retired("position-1", 2)]));
    expect([0, 1, 2].map((generation) => position.standing(generation))).toEqual(["unbound", "unbound", "unbound"]);
  });

  it("keeps no generation for a position an apply retired with no session, which never had one to tell", () => {
    const state = Position.fromEvents(stored([created("position-1"), retired("position-1", 2)])).state;
    expect(state).toMatchObject({ status: "retired", retiredBy: "apply" });
    expect(Object.hasOwn(state, "lastGeneration")).toBe(false);
  });
});

describe("replaying a drain's end", () => {
  const draining3 = [
    created("position-1", { topologyVersion: 2 }),
    bound("position-1", 1),
    drained("position-1", 3, 1),
  ] as const;

  it("throws on a declaration that follows a position that is not draining", () => {
    const histories: readonly (readonly [readonly PositionWrittenEvent[], string])[] = [
      [[], "absent"],
      [[created("position-1")], "created"],
      [[created("position-1"), bound("position-1", 1)], "bound"],
      [[created("position-1"), retired("position-1", 2)], "retired"],
    ];
    for (const [events, status] of histories) {
      expect(() => Position.fromEvents(stored([...events, declared("position-1", 1)]))).toThrow(
        `PositionHandOverDeclared cannot follow a position that is ${status}, in position/position-1 at stream version ${events.length + 1}`,
      );
    }
  });

  it("throws on a second declaration of the same drain's hand-over", () => {
    expect(() =>
      Position.fromEvents(stored([...draining3, declared("position-1", 1), declared("position-1", 1)])),
    ).toThrow(
      "PositionHandOverDeclared cannot follow a drain already ending, in position/position-1 at stream version 5",
    );
  });

  it("throws on a declaration for any generation but the draining session's", () => {
    expect(() => Position.fromEvents(stored([...draining3, declared("position-1", 2)]))).toThrow(
      "PositionHandOverDeclared gives generation 2 to a session of generation 1",
    );
  });

  it("throws on a retirement of a draining position at any version but the one that began the drain", () => {
    for (const version of [2, 4]) {
      expect(() => Position.fromEvents(stored([...draining3, retired("position-1", version)]))).toThrow(
        `PositionRetired gives version ${version} to a drain begun in version 3`,
      );
    }
  });

  it("throws on anything after the retirement that ends a drain", () => {
    const ended = [...draining3, declared("position-1", 1), retired("position-1", 3)];
    for (const next of [
      bound("position-1", 2),
      declared("position-1", 1),
      retired("position-1", 4),
      drained("position-1", 4, 1),
    ]) {
      expect(() => Position.fromEvents(stored([...ended, next]))).toThrow(/cannot follow a position that is retired/);
    }
  });

  it("refuses a declaration whose payload is not a whole generation from 1, or carries another key", () => {
    for (const payload of [{ generation: 0 }, { generation: 1.5 }, {}, { generation: 1, topologyVersion: 3 }]) {
      expect(Position.events.safeParse({ type: "PositionHandOverDeclared", v: 1, payload }).success).toBe(false);
    }
    expect(
      Position.events.safeParse({ type: "PositionHandOverDeclared", v: 2, payload: { generation: 1 } }).success,
    ).toBe(false);
  });
});

/** A PositionDrainApplied whose apply gave the drain a limit, ending by `endsBy`. */
function drainedBy(
  position: string,
  topologyVersion: number,
  generation: number,
  endsBy: number,
): PositionDrainApplied {
  const event = drained(position, topologyVersion, generation);
  return { ...event, payload: { ...event.payload, drainEndsBy: made(instant(endsBy)) } };
}

/** A PositionDrainExpired as an earlier expiry would have recorded it. */
function expired(position: string, generation: number): PositionDrainExpired {
  return {
    type: "PositionDrainExpired",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(70_001)),
    commandId: command("expire"),
    payload: { generation },
  };
}

const expire = { commandId: command("expire"), position: id("position-1") };

/** A position created at version 2, bound twice and drained by version 3 for its second session, until 70 000. */
const drainingUntil = (): Position =>
  Position.fromEvents(
    stored([
      created("position-1", { topologyVersion: 2 }),
      bound("position-1", 1),
      bound("position-1", 2),
      drainedBy("position-1", 3, 2, 70_000),
    ]),
  );

describe("deciding a drain's expiry (#297)", () => {
  it("records the expiry for the draining session, then the retirement at the version that began the drain, both asserted by the control plane", () => {
    expect(drainingUntil().expireDrain(expire, at(70_001))).toEqual({
      ok: true,
      value: [
        {
          type: "PositionDrainExpired",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 70_001,
          commandId: "expire",
          payload: { generation: 2 },
        },
        {
          type: "PositionRetired",
          v: 2,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: 70_001,
          commandId: "expire",
          payload: { ended: { by: "drain_end" }, topologyVersion: 3 },
        },
      ],
    });
  });

  it("refuses a drain at its limit and before it, and expires it one millisecond past", () => {
    for (const now of [69_999, 70_000]) {
      expect(drainingUntil().expireDrain(expire, at(now))).toEqual({ ok: false, error: { code: "drain_not_expired" } });
    }
    expect(drainingUntil().expireDrain(expire, at(70_001)).ok).toBe(true);
  });

  it("refuses a drain its apply gave no limit, however late the call", () => {
    for (const now of [70_001, Number.MAX_SAFE_INTEGER]) {
      expect(draining().expireDrain(expire, at(now))).toEqual({ ok: false, error: { code: "drain_not_expired" } });
    }
  });

  it("expires a drain whose limit is the latest instant only past it, which no call reaches", () => {
    const latest = Position.fromEvents(
      stored([created("position-1"), bound("position-1", 1), drainedBy("position-1", 2, 1, Number.MAX_SAFE_INTEGER)]),
    );
    expect(latest.expireDrain(expire, at(Number.MAX_SAFE_INTEGER))).toEqual({
      ok: false,
      error: { code: "drain_not_expired" },
    });
  });

  it("refuses a position that is not draining, and one whose drain has ended as retired", () => {
    const positions: readonly (readonly [readonly PositionWrittenEvent[], string])[] = [
      [[], "position_not_draining"],
      [[created("position-1")], "position_not_draining"],
      [[created("position-1"), bound("position-1", 1)], "position_not_draining"],
      [[created("position-1"), retired("position-1", 2)], "position_retired"],
      [
        [
          created("position-1"),
          bound("position-1", 1),
          drainedBy("position-1", 2, 1, 70_000),
          declared("position-1", 1),
          retired("position-1", 2),
        ],
        "position_retired",
      ],
      [
        [
          created("position-1"),
          bound("position-1", 1),
          drainedBy("position-1", 2, 1, 70_000),
          expired("position-1", 1),
          retired("position-1", 2),
        ],
        "position_retired",
      ],
    ];
    for (const [events, code] of positions) {
      expect(Position.fromEvents(stored(events)).expireDrain(expire, at(70_001))).toEqual({
        ok: false,
        error: { code },
      });
    }
  });

  it("copies nothing of the command into the events but its id and position, so a key it happened to carry never reaches them", () => {
    // A wider object than the command, as a caller's might be: only a literal is checked for unknown keys.
    const wider = { ...expire, generation: 7, topologyVersion: 9 };
    const decided = drainingUntil().expireDrain(wider, at(70_001));
    expect(decided.ok && decided.value.map((event) => event.payload)).toEqual([
      { generation: 2 },
      { topologyVersion: 3, ended: { by: "drain_end" } },
    ]);
  });
});

describe("a position whose drain expired (#297)", () => {
  const ended = (): Position =>
    Position.fromEvents(
      stored([
        created("position-1", { topologyVersion: 2 }),
        bound("position-1", 1),
        bound("position-1", 2),
        drainedBy("position-1", 3, 2, 70_000),
        expired("position-1", 2),
        retired("position-1", 3),
      ]),
    );

  it("is retired by the drain's end, at the version that began it, with its last session's generation and the drain ended by its expiry", () => {
    expect(ended().state).toMatchObject({
      status: "retired",
      topologyVersion: 2,
      retiredBy: "drain_end",
      retiredIn: 3,
      lastGeneration: 2,
      drainEndedBy: "expired",
    });
    expect(Object.hasOwn(ended().state, "session")).toBe(false);
    expect(Object.hasOwn(ended().state, "drainEndsBy")).toBe(false);
    expect(ended().admits(2)).toBe(false);
    expect([1, 2, 3].map((generation) => ended().standing(generation))).toEqual(["replaced", "retired", "unbound"]);
  });

  it("gives drain_expired as the reason its uncollected mail goes back", () => {
    expect(ended().returnReason()).toBe("drain_expired");
  });

  it("is still draining between the expiry and the retirement, as between a declaration and its retirement", () => {
    const between = Position.fromEvents(
      stored([
        created("position-1"),
        bound("position-1", 1),
        drainedBy("position-1", 2, 1, 70_000),
        expired("position-1", 1),
      ]),
    );
    expect(between.state).toMatchObject({ status: "draining", drainExpired: true });
    expect(between.returnReason()).toBeUndefined();
  });
});

describe("replaying a drain's expiry (#297)", () => {
  const limited = [created("position-1"), bound("position-1", 1), drainedBy("position-1", 2, 1, 70_000)] as const;

  it("throws on an expiry that follows a position that is not draining", () => {
    const histories: readonly (readonly [readonly PositionWrittenEvent[], string])[] = [
      [[], "absent"],
      [[created("position-1")], "created"],
      [[created("position-1"), bound("position-1", 1)], "bound"],
      [[created("position-1"), retired("position-1", 2)], "retired"],
    ];
    for (const [events, status] of histories) {
      expect(() => Position.fromEvents(stored([...events, expired("position-1", 1)]))).toThrow(
        `PositionDrainExpired cannot follow a position that is ${status}, in position/position-1 at stream version ${events.length + 1}`,
      );
    }
  });

  it("throws on an expiry of a drain its apply gave no limit", () => {
    expect(() =>
      Position.fromEvents(
        stored([created("position-1"), bound("position-1", 1), drained("position-1", 2, 1), expired("position-1", 1)]),
      ),
    ).toThrow("PositionDrainExpired cannot follow a drain given no limit, in position/position-1 at stream version 4");
  });

  it("throws on an expiry after a hand-over or an expiry, and on a hand-over after an expiry", () => {
    expect(() =>
      Position.fromEvents(stored([...limited, declared("position-1", 1), expired("position-1", 1)])),
    ).toThrow("PositionDrainExpired cannot follow a drain already ending, in position/position-1 at stream version 5");
    expect(() => Position.fromEvents(stored([...limited, expired("position-1", 1), expired("position-1", 1)]))).toThrow(
      "PositionDrainExpired cannot follow a drain already ending, in position/position-1 at stream version 5",
    );
    expect(() =>
      Position.fromEvents(stored([...limited, expired("position-1", 1), declared("position-1", 1)])),
    ).toThrow(
      "PositionHandOverDeclared cannot follow a drain already ending, in position/position-1 at stream version 5",
    );
  });

  it("throws on an expiry for any generation but the draining session's", () => {
    expect(() => Position.fromEvents(stored([...limited, expired("position-1", 2)]))).toThrow(
      "PositionDrainExpired gives generation 2 to a session of generation 1",
    );
  });

  it("refuses an expiry whose payload is not a whole generation from 1, or carries another key, or names another version", () => {
    for (const payload of [{ generation: 0 }, { generation: 1.5 }, {}, { generation: 1, drainEndsBy: 70_000 }]) {
      expect(Position.events.safeParse({ type: "PositionDrainExpired", v: 1, payload }).success).toBe(false);
    }
    expect(Position.events.safeParse({ type: "PositionDrainExpired", v: 2, payload: { generation: 1 } }).success).toBe(
      false,
    );
    expect(Position.events.safeParse({ type: "PositionDrainExpired", v: 1, payload: { generation: 1 } }).success).toBe(
      true,
    );
  });
});

describe("reading PositionRetired v2 (#577)", () => {
  const positionIdText = "position-1";
  function retirement(topologyVersion: number, ended: PositionRetiredPayload["ended"]): PositionRetired {
    return { ...retired(positionIdText, topologyVersion), v: 2, payload: { topologyVersion, ended } };
  }

  function replay(events: Parameters<typeof stored>[0]): Position {
    return Position.fromEvents(stored(events));
  }

  it("preserves each cause and the last generation across versions", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 6 }), (version, generation) => {
        const initial = created(positionIdText, { topologyVersion: version });
        const bindings = Array.from({ length: generation }, (_, i) => {
          const event = bound(positionIdText, i + 1);
          return { ...event, payload: { ...event.payload, charterVersion: version } };
        });
        const next = version + 1;
        for (const end of [retired(positionIdText, next), retirement(next, { by: "apply" })]) {
          const position = replay([initial, end]);
          expect(position.state).toEqual({
            ...initial.payload,
            origin: APPLY,
            status: "retired",
            retiredBy: "apply",
            retiredIn: next,
          });
          expect(position.returnReason()).toBe("no_session");
        }
        for (const by of ["owner", "hand_over", "expired"] as const) {
          const cause =
            by === "expired"
              ? [expired(positionIdText, generation)]
              : by === "hand_over"
                ? [declared(positionIdText, generation)]
                : [];
          for (const end of [retired(positionIdText, next), retirement(next, { by: "drain_end" })]) {
            const position = replay([
              initial,
              ...bindings,
              drainedBy(positionIdText, next, generation, 70_000),
              ...cause,
              end,
            ]);
            expect(position.state).toEqual({
              ...initial.payload,
              origin: APPLY,
              status: "retired",
              retiredBy: "drain_end",
              retiredIn: next,
              lastGeneration: generation,
              drainEndedBy: by,
            });
            if (by === "expired") expect(position.returnReason()).toBe("drain_expired");
          }
        }
        for (const by of ["hand_over", "owner", "replaced"] as const) {
          const position = replay([initial, ...bindings, retirement(version, { by, generation })]);
          expect(position.state).toEqual({
            ...initial.payload,
            origin: APPLY,
            status: "retired",
            retiredBy: "session_end",
            retiredIn: version,
            lastGeneration: generation,
            sessionEndedBy: by,
          });
          expect(position.standing(generation)).toBe("retired");
          expect(position.returnReason()).toBeUndefined();
        }
      }),
    );
  });

  it("loads both versions from one log, preserving a legacy expiry", async () => {
    const other = "position-2";
    await world.given(
      created(positionIdText),
      bound(positionIdText, 1),
      drainedBy(positionIdText, 2, 1, 70_000),
      expired(positionIdText, 1),
      retired(positionIdText, 2),
      created(other),
      bound(other, 1),
      { ...retirement(1, { by: "replaced", generation: 1 }), stream: Position.stream(id(other)) },
    );
    expect((await world.loadPosition(id(positionIdText))).model.returnReason()).toBe("drain_expired");
    expect((await world.loadPosition(id(other))).model.state).toMatchObject({
      status: "retired",
      sessionEndedBy: "replaced",
      lastGeneration: 1,
    });
    expect((await world.log()).filter((e) => e.type === "PositionRetired").map((e) => e.v)).toEqual([1, 2]);
  });

  it("reserves earlier for an upcast and keeps each stored version strict", () => {
    const type = "PositionRetired";
    const payload = { topologyVersion: 2 };
    expect(Position.events.parse({ type, v: 1, payload })).toEqual({
      type,
      v: 2,
      payload: { ...payload, ended: { by: "earlier" } },
    });
    expect(Position.events.safeParse({ type, v: 1, payload: { ...payload, ended: { by: "apply" } } }).success).toBe(
      false,
    );
    for (const ended of [
      { by: "earlier" },
      { by: "apply", generation: 1 },
      { by: "drain_end", extra: true },
      { by: "owner" },
      { by: "replaced", generation: 0 },
      { by: "hand_over", generation: 1.5 },
      { by: "other", generation: 1 },
    ]) {
      expect(Position.events.safeParse({ type, v: 2, payload: { ...payload, ended } }).success).toBe(false);
    }
  });

  it("throws on a cause that disagrees with the position, generation or version", () => {
    const start = created(positionIdText);
    const active = [start, bound(positionIdText, 1)];
    const end = retirement(1, { by: "owner", generation: 1 });
    for (const events of [
      [start, retirement(2, { by: "drain_end" })],
      [...active, drained(positionIdText, 2, 1), retirement(2, { by: "apply" })],
      [start, end],
      [...active, drained(positionIdText, 2, 1), end],
      [...active, retirement(1, { by: "replaced", generation: 2 })],
      [...active, retirement(2, { by: "hand_over", generation: 1 })],
    ]) {
      expect(() => replay(events)).toThrow(/PositionRetired/);
    }
  });
});

describe("reading and writing PositionCreated v2 (#578, #585)", () => {
  const GROUP = made(parseGroupKey("payments/builders"));
  const NAME = made(positionName("maple-otter"));

  /** The PositionCreated a join to the builders group would record, at version 2. */
  function joined(position: string, payload: Partial<PositionCreatedPayload> = {}): PositionCreated {
    return {
      ...created(position),
      v: 2,
      payload: {
        ...created(position).payload,
        key: made(parsePositionKey("payments/builders.maple-otter")),
        role: made(roleName("worker")),
        origin: {
          kind: "join",
          group: GROUP,
          name: NAME,
          credential: { kind: "standing_invite", id: made(standingInviteId("invite-1")) },
        },
        ...payload,
      },
    };
  }

  it("refuses to end an active numbered session outside a drain", () => {
    const position = id("position-1");
    const model = Position.fromEvents(stored([created(position), bound(position, 1)]));
    const endedBy = { kind: "person", id: "person-1" } as const;
    expect(model.endSession({ position, endedBy, commandId: command("end") }, at(1000))).toEqual({
      ok: false,
      error: { code: "position_not_in_group" },
    });
  });

  it("ends only the current group session, at its own version and generation", () => {
    const position = id("position-1");
    const model = Position.fromEvents(stored([joined(position), bound(position, 1), bound(position, 2)]));
    const request = { position, commandId: command("leave") };
    expect(model.declareHandOver({ ...request, generation: 1 }, at(1000))).toEqual({
      ok: false,
      error: { code: "hand_over_session_not_current" },
    });
    const endedBy = { kind: "person", id: "person-1" } as const;
    for (const by of ["hand_over", "owner"] as const) {
      const decision =
        by === "owner"
          ? model.endSession({ ...request, endedBy }, at(1000))
          : model.declareHandOver({ ...request, generation: 2 }, at(1000));
      expect(decision).toMatchObject({
        ok: true,
        value: [
          {
            type: "PositionRetired",
            v: 2,
            assertedBy: by === "owner" ? endedBy : { kind: "position", id: position },
            payload: { topologyVersion: 1, ended: { by, generation: 2 } },
          },
        ],
      });
    }
  });

  it("upcasts version 1 to the apply's origin, changing no other fact", () => {
    const { type, v, payload } = created("position-1");

    expect(Position.events.parse({ type, v, payload })).toEqual({ type, v: 2, payload: { ...payload, origin: APPLY } });
  });

  it("loads both versions from one log, an apply's and a join's position", async () => {
    await world.given(created("position-1"), joined("position-2"), bound("position-2", 1));

    expect((await world.loadPosition(id("position-1"))).model.state).toEqual({
      status: "created",
      ...created("position-1").payload,
      origin: APPLY,
    });
    expect((await world.loadPosition(id("position-2"))).model.state).toEqual({
      status: "bound",
      ...joined("position-2").payload,
      session: { ...bound("position-2", 1).payload, bindingPlace: { sequence: 3 }, boundAt: 600 },
    });
    expect((await world.log()).filter((e) => e.type === "PositionCreated").map((e) => e.v)).toEqual([1, 2]);
  });

  it("reads either invite as a join's credential, and an apply's position stored at version 2", () => {
    const credentials = [
      { kind: "role_invite", id: made(roleInviteId("invite-1")) },
      { kind: "standing_invite", id: made(standingInviteId("invite-1")) },
    ] as const;
    for (const credential of credentials) {
      const { type, v, payload } = joined("position-1", {
        origin: { kind: "join", group: GROUP, name: NAME, credential },
      });
      expect(Position.events.parse({ type, v, payload })).toEqual({ type, v, payload });
    }
    const { type, payload } = created("position-1");
    expect(Position.events.parse({ type, v: 2, payload: { ...payload, origin: APPLY } }).v).toBe(2);
  });

  it("refuses a join whose key or team is not its group's, an origin at version 1, and a version 2 without one", () => {
    const join = joined("position-1").payload;
    const { origin: _origin, ...withoutOrigin } = join;
    const refused = [
      { v: 2, payload: { ...join, key: "payments/builders.other-name" } },
      { v: 2, payload: { ...join, key: "payments/workers.maple-otter" } },
      { v: 2, payload: { ...join, key: "payments/maple-otter" } },
      { v: 2, payload: { ...join, team: "payments/api" } },
      { v: 2, payload: { ...join, origin: { ...join.origin, group: "payments/builders.maple-otter" } } },
      { v: 2, payload: { ...join, origin: { ...join.origin, credential: { kind: "enrolment_code", id: "code-1" } } } },
      { v: 2, payload: { ...join, origin: { kind: "apply", extra: true } } },
      { v: 2, payload: withoutOrigin },
      { v: 1, payload: { ...created("position-1").payload, origin: APPLY } },
      // A group's key from an apply, which no apply makes: version 1 refused
      // it before version 2 existed, and version 2 refuses it too.
      { v: 1, payload: { ...created("position-1").payload, key: "payments/builders.maple-otter" } },
      { v: 2, payload: { ...join, origin: APPLY } },
    ];
    for (const { v, payload } of refused) {
      expect(Position.events.safeParse({ type: "PositionCreated", v, payload }).success).toBe(false);
    }
  });

  it("reads a join to a group in a sub-team, whose team is the group's path up to its last slash", () => {
    const { type, v, payload } = joined("position-1", {
      key: made(parsePositionKey("payments/api/builders.maple-otter")),
      team: made(parseTeamPath("payments/api")),
      origin: {
        kind: "join",
        group: made(parseGroupKey("payments/api/builders")),
        name: NAME,
        credential: { kind: "standing_invite", id: made(standingInviteId("invite-1")) },
      },
    });

    expect(Position.events.parse({ type, v, payload })).toEqual({ type, v, payload });
    expect(Position.events.safeParse({ type, v, payload: { ...payload, team: "payments" } }).success).toBe(false);
  });

  it("keeps a join's origin through each way of retiring", () => {
    const { origin } = joined("position-1").payload;
    const byApply = Position.fromEvents(stored([joined("position-1"), retired("position-1", 2)]));
    const byDrainEnd = Position.fromEvents(
      stored([joined("position-1"), bound("position-1", 1), drained("position-1", 2, 1), retired("position-1", 2)]),
    );

    expect(byApply.state).toMatchObject({ status: "retired", retiredBy: "apply", origin });
    expect(byDrainEnd.state).toMatchObject({ status: "retired", retiredBy: "drain_end", origin });
  });

  it("writes version 2 for a position an apply creates", () => {
    const decided = Position.fromEvents([]).create(
      { commandId: command("create"), position: id("position-1"), ...created("position-1").payload },
      at(5_000),
    );

    expect(decided.ok && decided.value.map((event) => [event.type, event.v])).toEqual([["PositionCreated", 2]]);
  });
});
