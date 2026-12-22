import { z } from "zod";
import { type EnrolmentCodeId, enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type RoleInviteId, roleInviteId } from "../role-invite-id/role-invite-id.ts";
import {
  storedPositionKey,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { upcastSessionBoundV1, upcastSessionBoundV2 } from "./position-upcasters.ts";

// A seat in a topology, in a stream of its own whose id is the position's id.
// The apply that first names its key opens the stream, through a policy, and
// the event repeats what the position needs from that apply, so the position
// never reads the topology's stream. A session comes to hold the position by
// redeeming an enrolment code or a role invite, which binds it, through a
// policy, with the next generation number. A later binding replaces it, and the session
// token of an earlier generation stops working.

export type PositionCreatedPayload = {
  /** The topology whose apply created the position. */
  readonly topology: TopologyName;
  /** The version of the topology that apply made. */
  readonly topologyVersion: number;
  readonly key: PositionKey;
  /** The team the position sits in and the role it holds there: its one membership, until memberships are a list. */
  readonly team: TeamPath;
  readonly role: RoleName;
};

/** Asserted by the control plane: creating a position is its own decision about its own records. */
export type PositionCreated = NewEvent<"PositionCreated", 1, PositionCreatedPayload>;

/** What a session was bound by: the enrolment code or the role invite whose redemption bound it. */
export type SessionSource =
  | { readonly kind: "enrolment_code"; readonly id: EnrolmentCodeId }
  | { readonly kind: "role_invite"; readonly id: RoleInviteId };

export type SessionBoundPayload = {
  /** 1 for the position's first session, then one more for each binding: it tells a current session token from an earlier one. */
  readonly generation: number;
  /** The redemption that bound the session. Every binding recorded before version 3 was an enrolment code's. */
  readonly boundBy: SessionSource;
  /**
   * The version of the charter report-in gave the session: the version of the
   * topology it was built from. Every binding version 2 or 3 records has it;
   * it is absent only from a binding recorded as version 1, which was given
   * no charter.
   */
  readonly charterVersion?: number;
};

/**
 * Asserted by the control plane: binding a session is its own decision about
 * its own records. It claims nothing about whether the session it replaces
 * has stopped.
 */
export type SessionBound = NewEvent<"SessionBound", 3, SessionBoundPayload>;

export type PositionVersionAppliedPayload = {
  /** The version of the position's topology that the apply made, later than the one the position was at. */
  readonly topologyVersion: number;
};

/**
 * Asserted by the control plane: an apply of the position's topology carried
 * the position to a new version of it, keeping its key, team and role. It is
 * a decision about the control plane's own records, and claims nothing about
 * whether a bound session has read the new charter.
 */
export type PositionVersionApplied = NewEvent<"PositionVersionApplied", 1, PositionVersionAppliedPayload>;
export type PositionEvent = PositionCreated | SessionBound | PositionVersionApplied;

const storedEnrolmentCodeId = z.string().transform((input, context) => {
  const made = enrolmentCodeId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const storedRoleInviteId = z.string().transform((input, context) => {
  const made = roleInviteId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const storedSessionSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("enrolment_code"), id: storedEnrolmentCodeId }),
  z.strictObject({ kind: z.literal("role_invite"), id: storedRoleInviteId }),
]);

const positionEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("PositionCreated"),
    v: z.literal(1),
    payload: z.strictObject({
      topology: storedTopologyName,
      topologyVersion: z.int().min(1),
      key: storedPositionKey,
      team: storedTeamPath,
      role: storedRoleName,
    }),
  }),
  // Each released version of SessionBound is read, and an older one is
  // upcast, so the fold and every reader see the current version alone.
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("SessionBound"),
        v: z.literal(1),
        payload: z.strictObject({ generation: z.int().min(1), enrolmentCode: storedEnrolmentCodeId }),
      })
      .transform((body) => ({
        type: body.type,
        v: 3 as const,
        payload: upcastSessionBoundV2(upcastSessionBoundV1(body.payload)),
      })),
    z
      .strictObject({
        type: z.literal("SessionBound"),
        v: z.literal(2),
        payload: z.strictObject({
          generation: z.int().min(1),
          enrolmentCode: storedEnrolmentCodeId,
          charterVersion: z.int().min(1),
        }),
      })
      .transform((body) => ({ type: body.type, v: 3 as const, payload: upcastSessionBoundV2(body.payload) })),
    z.strictObject({
      type: z.literal("SessionBound"),
      v: z.literal(3),
      payload: z.strictObject({
        generation: z.int().min(1),
        boundBy: storedSessionSource,
        charterVersion: z.int().min(1),
      }),
    }),
  ]),
  z.strictObject({
    type: z.literal("PositionVersionApplied"),
    v: z.literal(1),
    payload: z.strictObject({ topologyVersion: z.int().min(1) }),
  }),
]);

/**
 * Each status carries only what exists in it: a position not created has no
 * key, and one with no session bound has no generation. A bound position
 * holds one session, the latest bound; the state has room for no other.
 */
export type PositionState =
  | { readonly status: "absent" }
  | ({ readonly status: "created" } & PositionCreatedPayload)
  | ({ readonly status: "bound" } & PositionCreatedPayload & { readonly session: SessionBoundPayload });

export type PositionError =
  /** The position's stream is already open. Only a policy creates positions, so this is a bug where it is seen. */
  | { readonly code: "position_already_created" }
  /**
   * The position was never created. Only a policy binds sessions, for a code
   * issued for a created position, so this too is a bug where it is seen.
   */
  | { readonly code: "position_unknown" }
  /**
   * The version named is not later than the one the position is at. An apply
   * only moves a position forward, and only a policy carries a position to a
   * version, so this is a bug where it is seen.
   */
  | { readonly code: "position_version_not_later" };

/** Create the position `position` for the apply that names it. Issued by the topology's policy, never by a caller. */
export type CreatePosition = Command & { readonly position: PositionId } & PositionCreatedPayload;

/**
 * Bind a session to `position` for the redemption `boundBy` names. Issued by
 * the policy of the enrolment code or role invite redeemed, never by a caller.
 */
export type BindSession = Command & { readonly position: PositionId; readonly boundBy: SessionSource };

/**
 * Carry `position` to `topologyVersion` of its topology, for the apply that
 * made that version. Issued by the topology's policy, never by a caller.
 */
export type ApplyPositionVersion = Command & { readonly position: PositionId } & PositionVersionAppliedPayload;

type Decision = Result<readonly PositionEvent[], PositionError>;

/** Where one session of a position stands: see {@link Position.standing}. */
export type SessionStanding = "current" | "replaced" | "unbound";

export class Position {
  static readonly streamKind: string = "position";
  static readonly events: z.ZodType<EventBody<PositionEvent>> = positionEvents;

  readonly state: PositionState;

  private constructor(state: PositionState) {
    this.state = state;
  }

  static stream(id: PositionId): StreamRef {
    return { kind: Position.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<PositionEvent>[]): Position {
    return events.reduce((position, event) => position.#evolve(event), new Position({ status: "absent" }));
  }

  create(command: CreatePosition, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        break;
      case "created":
      case "bound":
        return err({ code: "position_already_created" });
      default:
        return unreachable(this.state);
    }
    // Copied field by field: the event's schema is strict, and a key the
    // command happened to carry would make the stream unloadable.
    const payload: PositionCreatedPayload = {
      topology: command.topology,
      topologyVersion: command.topologyVersion,
      key: command.key,
      team: command.team,
      role: command.role,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "PositionCreated", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`CreatePosition decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "PositionCreated",
        v: 1,
        stream: Position.stream(command.position),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Bind a session, replacing any bound before it. The first binding is
   * generation 1 and each later one the next number, so the session tokens of
   * every earlier binding stop working: see {@link Position.admits}. The
   * binding records the charter version the session is given: the version of
   * the topology the position belongs to, from which report-in builds it.
   */
  bind(command: BindSession, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "created":
      case "bound":
        break;
      default:
        return unreachable(this.state);
    }
    const payload: SessionBoundPayload = {
      generation: nextGeneration(this.state),
      // Copied field by field, as the creation's payload is: the event's
      // schema is strict, and a key the command happened to carry would make
      // the stream unloadable.
      boundBy:
        command.boundBy.kind === "enrolment_code"
          ? { kind: "enrolment_code", id: command.boundBy.id }
          : { kind: "role_invite", id: command.boundBy.id },
      charterVersion: this.state.topologyVersion,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "SessionBound", v: 3, payload });
    if (!readBack.success) {
      throw new Error(`BindSession decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "SessionBound",
        v: 3,
        stream: Position.stream(command.position),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Carry the position to a later version of its topology. A session bound
   * after it records that version as its charter's, since a binding records
   * the version the position is at; the session already bound keeps the
   * charter version its binding recorded.
   */
  applyVersion(command: ApplyPositionVersion, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "created":
      case "bound":
        break;
      default:
        return unreachable(this.state);
    }
    if (command.topologyVersion <= this.state.topologyVersion) return err({ code: "position_version_not_later" });
    // Copied field by field, as the creation's payload is: the event's schema
    // is strict, and a key the command happened to carry would make the stream
    // unloadable.
    const payload: PositionVersionAppliedPayload = { topologyVersion: command.topologyVersion };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "PositionVersionApplied", v: 1, payload });
    if (!readBack.success) {
      throw new Error(
        `ApplyPositionVersion decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`,
      );
    }
    return ok([
      {
        type: "PositionVersionApplied",
        v: 1,
        stream: Position.stream(command.position),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Whether a session token of `generation` speaks for this position: only
   * while a session is bound, and only for the generation of the latest
   * binding, so one session holds the position at a time.
   */
  admits(generation: number): boolean {
    return this.standing(generation) === "current";
  }

  /**
   * Where a session of `generation` stands: `current` while it holds the
   * position, `replaced` once a later binding does, and `unbound` for a
   * generation the position never bound, or a position with no session.
   */
  standing(generation: number): SessionStanding {
    switch (this.state.status) {
      case "absent":
      case "created":
        return "unbound";
      case "bound": {
        const current = this.state.session.generation;
        if (generation === current) return "current";
        return Number.isSafeInteger(generation) && generation >= 1 && generation < current ? "replaced" : "unbound";
      }
      default:
        return unreachable(this.state);
    }
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<PositionEvent>): Position {
    const at = `in position/${event.stream.id} at stream version ${event.streamVersion}`;
    switch (event.type) {
      case "PositionCreated":
        if (this.state.status !== "absent") {
          throw new Error(`PositionCreated cannot follow a position that is ${this.state.status}, ${at}`);
        }
        return new Position({ status: "created", ...event.payload });
      case "SessionBound": {
        if (this.state.status === "absent") {
          throw new Error(`SessionBound cannot follow a position that is absent, ${at}`);
        }
        const next = nextGeneration(this.state);
        if (event.payload.generation !== next) {
          throw new Error(`SessionBound gives generation ${event.payload.generation} where ${next} is next, ${at}`);
        }
        const { topology, topologyVersion, key, team, role } = this.state;
        return new Position({
          status: "bound",
          topology,
          topologyVersion,
          key,
          team,
          role,
          session: event.payload,
        });
      }
      case "PositionVersionApplied": {
        if (this.state.status === "absent") {
          throw new Error(`PositionVersionApplied cannot follow a position that is absent, ${at}`);
        }
        const { topologyVersion } = event.payload;
        if (topologyVersion <= this.state.topologyVersion) {
          throw new Error(
            `PositionVersionApplied gives version ${topologyVersion} to a position at version ${this.state.topologyVersion}, ${at}`,
          );
        }
        return new Position({ ...this.state, topologyVersion });
      }
      default:
        return unreachable(event);
    }
  }
}

/** The generation the next binding takes: 1 for a position never bound, else one past the bound session's. */
function nextGeneration(state: Exclude<PositionState, { readonly status: "absent" }>): number {
  return state.status === "bound" ? state.session.generation + 1 : 1;
}
