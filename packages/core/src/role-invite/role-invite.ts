import { z } from "zod";
import {
  ENROLMENT_CODE_LIFETIME_DEFAULT,
  ENROLMENT_CODE_LIFETIME_MAX,
  ENROLMENT_CODE_LIFETIME_MIN,
  type Issuer,
} from "../enrolment-code/enrolment-code.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { isPersonId, type RecordedPerson } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import type { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import type { RoleBindings } from "../role-bindings/role-bindings.ts";
import { type RoleInviteId, roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { addDuration, type Duration, type Instant, storedInstant } from "../time/time.ts";
import type { Topology } from "../topology/topology.ts";
import {
  storedGroupKey,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { GroupKey, PositionName, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { upcastRoleInviteIssuedV1 } from "./role-invite-upcasters.ts";

// An invitation to hold a role in a team, in a stream of its own whose id is
// the invite's id. For numbered positions an owner or admin issues it for some
// number of uses, and each redemption takes the first free position
// and binds it, through a policy, in the same command. The positions are the
// role's in the team when the invite was issued, recorded in the issue as a
// computed fact, so a redemption declares their streams from the invite and
// never reads the topology's stream. A group redemption reads the current
// topology to check the ceiling and the uninterrupted run of the role.

export type RoleInviteIssuedPayload = {
  readonly topology: TopologyName;
  readonly team: TeamPath;
  readonly role: RoleName;
  /** How many redemptions the invite allows: bounded by the position list only for a numbered role. */
  readonly uses: number;
  /** The first instant at which the invite is no longer accepted. */
  readonly expiresAt: Instant;
  readonly issuedBy: RecordedPerson;
  readonly target:
    | { readonly kind: "positions"; readonly positions: readonly PositionId[] }
    | { readonly kind: "group"; readonly group: GroupKey; readonly role: RoleName; readonly appliedIn: number };
};

/** Asserted by the person who issued the invite: issuing is their act, which the control plane records. */
export type RoleInviteIssued = NewEvent<"RoleInviteIssued", 2, RoleInviteIssuedPayload>;

export type RoleInviteRedeemedPayload = {
  /** The position this redemption took, which the policy that follows binds. */
  readonly position: PositionId;
};

/** Asserted by the control plane: accepting the invite and choosing the position are its own decisions. */
export type RoleInviteRedeemed = NewEvent<"RoleInviteRedeemed", 1, RoleInviteRedeemedPayload>;
export type RoleInviteEvent = RoleInviteIssued | RoleInviteRedeemed;

const storedPositionId = z.string().transform((input, context) => {
  const made = positionId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const issueFields = {
  topology: storedTopologyName,
  team: storedTeamPath,
  role: storedRoleName,
  uses: z.int().min(1),
  expiresAt: storedInstant,
  issuedBy: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("person"), id: z.string().min(1) })]),
};
const positions = z
  .array(storedPositionId)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "a position named twice");
const target = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("positions"), positions }),
  z.strictObject({
    kind: z.literal("group"),
    // A group entry never has the dotted suffix of a position opened at join.
    group: storedGroupKey,
    role: storedRoleName,
    appliedIn: z.int().min(1),
  }),
]);

const roleInviteEvents = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("RoleInviteIssued"),
        v: z.literal(1),
        payload: z
          .strictObject({ ...issueFields, positions })
          .refine((payload) => payload.uses <= payload.positions.length, "more uses than positions"),
      })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastRoleInviteIssuedV1(body.payload) })),
    z.strictObject({
      type: z.literal("RoleInviteIssued"),
      v: z.literal(2),
      payload: z
        .strictObject({ ...issueFields, target })
        .refine(
          ({ target, uses }) => target.kind !== "positions" || uses <= target.positions.length,
          "more uses than positions",
        )
        .refine(({ target, role }) => target.kind !== "group" || target.role === role, "group has another role")
        .refine(
          ({ target, team }) =>
            target.kind !== "group" || target.group.slice(0, target.group.lastIndexOf("/")) === team,
          "group belongs to another team",
        ),
    }),
  ]),
  z.strictObject({
    type: z.literal("RoleInviteRedeemed"),
    v: z.literal(1),
    payload: z.strictObject({ position: storedPositionId }),
  }),
]);

/**
 * Each status carries only what exists in it: an invite never issued has no
 * role, and `taken` lists the positions its redemptions took, in order.
 * A numbered position can appear in it twice: redeeming takes a position with no
 * binding now, and one released after an earlier redemption took it (issue
 * #126) is free again, so the fold accepts a repeat rather than refuse a
 * history the decision can make.
 */
export type RoleInviteState =
  | { readonly status: "absent" }
  | ({ readonly status: "issued" } & RoleInviteIssuedPayload & { readonly taken: readonly PositionId[] });

export type RoleInviteIssueError =
  /** The person issuing is neither an owner nor an admin of the topology the command names. */
  | { readonly code: "role_invite_not_owner" }
  /** The topology has no group with this key. */
  | { readonly code: "group_unknown" }
  /** The topology was never applied, or holds no position of the role in the team. */
  | { readonly code: "role_unknown" }
  /** The uses asked for are outside 1 to the number of the role's positions in the team. */
  | { readonly code: "role_invite_uses_out_of_range" }
  /** The lifetime asked for is outside the enrolment code's bounds, which the invite shares. */
  | { readonly code: "role_invite_lifetime_out_of_range" };

/**
 * A refusal to issue as the invite decides and stores it: the error, with the
 * id of the person who asked, so a retry of the command is checked against
 * the issuer it carries, as an enrolment code's is.
 */
export type IssueRoleInviteRefusal = RoleInviteIssueError & { readonly issuer: string };

const refusedIssuer = z.string().refine(isPersonId, "not a person's id");
export const issueRoleInviteRefusal: z.ZodType<IssueRoleInviteRefusal> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("role_invite_not_owner"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("group_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("role_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("role_invite_uses_out_of_range"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("role_invite_lifetime_out_of_range"), issuer: refusedIssuer }),
]);

/** Why an invite cannot be redeemed. One both spent and expired is told it is spent. */
export type RedeemRoleInviteError =
  /** No invite of that id was issued. */
  | { readonly code: "role_invite_invalid" }
  /** Every use the invite allows is taken. */
  | { readonly code: "role_invite_used" }
  /** The call's time is at or past the invite's expiry. */
  | { readonly code: "role_invite_expired" }
  /**
   * For numbered positions,
   * a position the invite recorded is one the topology no longer has, or no
   * position of the invite is free and an apply retired one of them: the
   * role is not the role it was issued for.
   */
  | { readonly code: "role_invite_outdated" }
  | { readonly code: "group_joins_closed" }
  | { readonly code: "group_full" }
  | { readonly code: "position_names_exhausted" }
  /**
   * No position of the invite is free, none was retired, and an apply removed
   * one while a session was bound to it: its session is handing over and
   * no other session takes it. Once the drain ends that position is retired,
   * and the invite is `role_invite_outdated`.
   */
  | { readonly code: "position_draining" }
  /** Each of the invite's positions is bound now, by a session of this invite or any other. */
  | { readonly code: "role_invite_no_position" };

/** A refusal to redeem as the invite decides and stores it: the error, with the invite's id, which is not secret. */
export type RedeemRoleInviteRefusal = RedeemRoleInviteError & { readonly invite: RoleInviteId };

const refusedInvite = z.string().transform((input, context) => {
  const made = roleInviteId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});
export const redeemRoleInviteRefusal: z.ZodType<RedeemRoleInviteRefusal> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("role_invite_invalid"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("role_invite_used"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("role_invite_expired"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("group_joins_closed"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("group_full"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("position_names_exhausted"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("role_invite_outdated"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("position_draining"), invite: refusedInvite }),
  z.strictObject({ code: z.literal("role_invite_no_position"), invite: refusedInvite }),
]);

/**
 * Issue an invite to hold `role` in `team` of `topology`, for `uses`
 * redemptions (1 when absent), lasting `lifetime` from the call's time (the
 * enrolment code's default when absent). The command names the topology so
 * the handler can declare its stream and its role bindings' before anything
 * is loaded.
 */
export type IssueRoleInvite = Command & {
  readonly topology: TopologyName;
  readonly uses?: number;
  readonly lifetime?: Duration;
  readonly issuedBy: Issuer;
} & ({ readonly group: GroupKey } | { readonly team: TeamPath; readonly role: RoleName });

/** The command as handled: with the id of the invite to issue, which names its stream before anything is loaded. */
export type IssueRoleInviteAs = IssueRoleInvite & { readonly invite: RoleInviteId };

/**
 * Redeem the invite `invite`. `positions` are the invite's own, as its issue
 * recorded them, which the operation read so the handler can declare their
 * streams before anything is loaded; none when no invite of that id exists.
 */
export type RedeemRoleInvite = Command & { readonly invite: RoleInviteId; readonly positions: readonly PositionId[] };

type Decision<E extends DomainError> = Result<readonly RoleInviteEvent[], E>;

export class RoleInvite {
  static readonly streamKind: string = "role-invite";
  static readonly events: z.ZodType<EventBody<RoleInviteEvent>> = roleInviteEvents;

  readonly state: RoleInviteState;

  private constructor(state: RoleInviteState) {
    this.state = state;
  }

  static stream(id: RoleInviteId): StreamRef {
    return { kind: RoleInvite.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<RoleInviteEvent>[]): RoleInvite {
    return events.reduce((invite, event) => invite.#evolve(event), new RoleInvite({ status: "absent" }));
  }

  /**
   * Issue this invite, with `bindings` and `topology`, the role bindings and
   * the applied topology of the topology the command names. The issuer is
   * judged first: one who holds neither role is `role_invite_not_owner` and
   * learns nothing of the topology. An owner or admin is told `role_unknown` for a
   * team or role that holds no position, and for a topology never applied.
   * The uses are judged before the lifetime.
   */
  issue(
    command: IssueRoleInviteAs,
    { bindings, topology }: { readonly bindings: RoleBindings; readonly topology: Topology },
    context: CallContext,
  ): Decision<IssueRoleInviteRefusal> {
    switch (this.state.status) {
      case "absent":
        break;
      case "issued":
        // The id came from the call context, which gives a new one every call.
        throw new Error(`RoleInvite ${command.invite} is already issued: the call context gave an id already in use`);
      default:
        return unreachable(this.state);
    }
    const issuer = command.issuedBy.id;
    if (!bindings.mayManage(issuer)) return err({ code: "role_invite_not_owner", issuer });
    let target: RoleInviteIssuedPayload["target"];
    let address: { readonly team: TeamPath; readonly role: RoleName };
    if ("group" in command) {
      const group = currentGroup(topology, command.group);
      if (group === undefined) return err({ code: "group_unknown", issuer });
      address = group;
      target = { kind: "group", group: command.group, role: group.role, appliedIn: group.appliedIn };
    } else {
      const positions = rolePositions(topology, command);
      if (positions.length === 0) return err({ code: "role_unknown", issuer });
      address = command;
      target = { kind: "positions", positions };
    }
    const uses = command.uses ?? 1;
    if (!Number.isSafeInteger(uses) || uses < 1 || (target.kind === "positions" && uses > target.positions.length)) {
      return err({ code: "role_invite_uses_out_of_range", issuer });
    }
    const lifetime = command.lifetime ?? ENROLMENT_CODE_LIFETIME_DEFAULT;
    if (lifetime < ENROLMENT_CODE_LIFETIME_MIN || lifetime > ENROLMENT_CODE_LIFETIME_MAX) {
      return err({ code: "role_invite_lifetime_out_of_range", issuer });
    }
    const payload: RoleInviteIssuedPayload = {
      topology: command.topology,
      team: address.team,
      role: address.role,
      uses,
      expiresAt: addDuration(context.now, lifetime),
      // Copied field by field: the event's schema is strict, and a key the
      // caller's object happened to carry would make the stream unloadable.
      issuedBy: { kind: "person", id: command.issuedBy.id },
      target,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = RoleInvite.events.safeParse({ type: "RoleInviteIssued", v: 2, payload });
    if (!readBack.success) {
      throw new Error(`IssueRoleInvite decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "RoleInviteIssued",
        v: 2,
        stream: RoleInvite.stream(command.invite),
        assertedBy: { kind: "person", id: payload.issuedBy.id },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Redeem this invite at the call's time, with `positions`, the invite's
   * positions loaded from their streams in the order its issue recorded. An
   * invite never issued is `role_invite_invalid`; one whose uses are all
   * taken is `role_invite_used`, judged before its expiry; one whose expiry is
   * at or before the call's time is `role_invite_expired`. A group join needs a free place. A numbered invite with a
   * position the topology no longer has is `role_invite_outdated`, since the
   * role it was issued for is not the role as it stands. Otherwise it takes
   * the first position with no session bound now that is not retired, and
   * never a retired or a draining one. With none such it is
   * `role_invite_outdated` when an apply retired one of its positions, since
   * the role has changed since it was issued, `position_draining` when none
   * was retired and one drains, and `role_invite_no_position` when every one
   * is bound, by any session.
   */
  redeem(
    command: RedeemRoleInvite,
    positions: readonly Position[],
    context: CallContext,
    opening?: {
      readonly topology: Topology;
      readonly count: number;
      readonly position: PositionId;
      readonly name: PositionName | undefined;
    },
  ): Decision<RedeemRoleInviteRefusal> {
    const invite = command.invite;
    switch (this.state.status) {
      case "absent":
        if (command.positions.length > 0) {
          throw new Error(`RedeemRoleInvite names positions for invite ${invite}, which was never issued`);
        }
        return err({ code: "role_invite_invalid", invite });
      case "issued":
        break;
      default:
        return unreachable(this.state);
    }
    const recorded = this.state.target.kind === "positions" ? this.state.target.positions : undefined;
    if (
      recorded !== undefined &&
      (command.positions.length !== recorded.length ||
        positions.length !== recorded.length ||
        command.positions.some((each, index) => each !== recorded[index]))
    ) {
      throw new Error(`RedeemRoleInvite names other positions than invite ${invite} recorded`);
    }
    if (this.state.taken.length >= this.state.uses) return err({ code: "role_invite_used", invite });
    if (context.now >= this.state.expiresAt) return err({ code: "role_invite_expired", invite });
    if (this.state.target.kind === "group") {
      if (opening === undefined) throw new Error("A group redemption requires an opening decision");
      const target = this.state.target;
      const group = currentGroup(opening.topology, target.group);
      if (group === undefined || group.role !== target.role || group.appliedIn !== target.appliedIn)
        return err({ code: "role_invite_outdated", invite });
      if (opening.count >= group.up_to) return err({ code: "group_full", invite });
      if (opening.name === undefined) return err({ code: "position_names_exhausted", invite });
      return this.#take(command, opening.position, context);
    }
    if (recorded === undefined) throw new Error("No positions for a numbered invite");
    let free: PositionId | undefined;
    let anyRetired = false;
    let anyDraining = false;
    for (const [index, position] of positions.entries()) {
      switch (position.state.status) {
        case "absent":
          return err({ code: "role_invite_outdated", invite });
        case "created":
          free ??= recorded[index];
          break;
        case "bound":
          break;
        // Never taken: a retired position is one the role no longer has, so a free one of the invite's is taken
        // instead, and with none free the invite is outdated, not merely full.
        case "retired":
          anyRetired = true;
          break;
        // Never taken: its session is handing over, and a second session must not take the position from it.
        case "draining":
          anyDraining = true;
          break;
        default:
          return unreachable(position.state);
      }
    }
    if (free === undefined)
      return err({
        code: anyRetired ? "role_invite_outdated" : anyDraining ? "position_draining" : "role_invite_no_position",
        invite,
      });
    return this.#take(command, free, context);
  }

  #take(command: RedeemRoleInvite, position: PositionId, context: CallContext): Decision<RedeemRoleInviteRefusal> {
    const { invite } = command;
    const payload: RoleInviteRedeemedPayload = { position };
    const readBack = RoleInvite.events.safeParse({ type: "RoleInviteRedeemed", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`RedeemRoleInvite decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "RoleInviteRedeemed",
        v: 1,
        stream: RoleInvite.stream(invite),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<RoleInviteEvent>): RoleInvite {
    const at = `in role-invite/${event.stream.id} at stream version ${event.streamVersion}`;
    switch (event.type) {
      case "RoleInviteIssued":
        if (this.state.status !== "absent") {
          throw new Error(`RoleInviteIssued cannot follow an invite that is ${this.state.status}, ${at}`);
        }
        return new RoleInvite({ status: "issued", ...event.payload, taken: [] });
      case "RoleInviteRedeemed": {
        if (this.state.status === "absent") {
          throw new Error(`RoleInviteRedeemed cannot follow an invite that is absent, ${at}`);
        }
        const { position } = event.payload;
        if (this.state.taken.length >= this.state.uses) {
          throw new Error(`RoleInviteRedeemed follows an invite whose ${this.state.uses} uses are taken, ${at}`);
        }
        const { target } = this.state;
        if (target.kind === "group" && this.state.taken.includes(position)) {
          throw new Error(`RoleInviteRedeemed takes group position ${position} twice, ${at}`);
        }
        if (target.kind === "positions" && !target.positions.includes(position)) {
          throw new Error(`RoleInviteRedeemed takes position ${position}, which the invite does not name, ${at}`);
        }
        return new RoleInvite({ ...this.state, taken: [...this.state.taken, position] });
      }
      default:
        return unreachable(event);
    }
  }
}

/** A group survives a ceiling edit, but neither removal nor a different role, even if later undone. */
function currentGroup(topology: Topology, key: GroupKey) {
  const group = topology.at(topology.version)?.document.groups?.find((each) => each.key === key);
  if (group === undefined) return undefined;
  let appliedIn = topology.version;
  while (
    appliedIn > 1 &&
    topology.at(appliedIn - 1)?.document.groups?.some((each) => each.key === key && each.role === group.role)
  )
    appliedIn--;
  return { ...group, appliedIn };
}

/** The ids of the positions of `role` in `team` in the applied topology, in the topology's order; none if it was never applied. */
function rolePositions(
  topology: Topology,
  { team, role }: { readonly team: TeamPath; readonly role: RoleName },
): readonly PositionId[] {
  switch (topology.state.status) {
    case "not_applied":
      return [];
    case "applied": {
      const { document, positions } = topology.state;
      return document.positions.flatMap((each, index) => {
        if (each.team !== team || each.role !== role) return [];
        const entry = positions[index];
        // The topology's fold checks the two lists name the same keys in the same order.
        if (entry === undefined || entry.key !== each.key) throw new Error(`No id recorded for position ${each.key}`);
        return [entry.id];
      });
    }
    default:
      return unreachable(topology.state);
  }
}
