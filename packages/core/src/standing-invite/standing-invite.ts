import { z } from "zod";
import type { CredentialInvalid, CredentialKey } from "../credential/credential.ts";
import { drainDueAt } from "../due/due.ts";
import type { Issuer } from "../enrolment-code/enrolment-code.ts";
import type { CommandId, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { isPersonId, type PersonSignIn, type RecordedPerson } from "../identity/identity.ts";
import { type LastHeard, presenceEnds } from "../last-heard/last-heard.ts";
import { storedPositionId } from "../message-party/message-party.ts";
import type { EventBody } from "../model/model.ts";
import type { BoundSession, Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import type { RoleBindings } from "../role-bindings/role-bindings.ts";
import { Secret } from "../secret/secret.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { STANDING_INVITE_MARK } from "../standing-invite-text/standing-invite-text.ts";
import { addDuration, type Duration, duration, type Instant, instant, storedInstant } from "../time/time.ts";
import { currentGroup, type Topology } from "../topology/topology.ts";
import { storedPositionKey } from "../topology-document/topology-document.ts";
import type { GroupKey, PositionKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type StandingInviteCovers,
  type StandingInviteEvent,
  type StandingInviteIssued,
  type StandingInviteIssuedPayload,
  type StandingInviteRedeemed,
  type StandingInviteRedeemedPayload,
  type StandingInviteRevoked,
  type StandingInviteTarget,
  type StandingJoinHarness,
  standingInviteEvents,
} from "./standing-invite-events.ts";

// An invitation that lasts, for a harness whose machine may be wiped between
// turns (docs/design/standing-invites.md). An owner or admin issues it for one
// position or for a role in a team up to a number of seats, and a join takes
// a seat by four rules: the session's own silent seat, else a free one, else
// the seat of this invite's session silent longest, never a present session
// nor one another credential bound. Each join is recorded in the invite's own
// stream with what it found, so replay never reads presence again, and the
// position binds the session through a policy in the same command.
//
// An invite may replace another (#493): its chain is the invite it replaced,
// then the one that one replaced, and so on, recorded at its issue. The
// sessions a join counts as its own are those any invite of the chain bound,
// so a session that joined by the first takes its seat back with the newest.

/** How long an invite lasts when its owner gives no lifetime. */
export const STANDING_INVITE_LIFETIME_DEFAULT: Duration = days(90);
/** The shortest lifetime an owner may give. */
export const STANDING_INVITE_LIFETIME_MIN: Duration = minutes(1);
/** The longest lifetime an owner may give. */
export const STANDING_INVITE_LIFETIME_MAX: Duration = days(365);

/**
 * The invite's text: the mark, the id, a dot and the HMAC under the
 * credential key over the kind and the id. Computed, never stored, so a
 * retry gives the same text and no table holds it.
 */
export async function standingInviteText(key: CredentialKey, id: StandingInviteId): Promise<Secret<string>> {
  const signed = await key.sign("standing_invite", id);
  return new Secret(`${STANDING_INVITE_MARK}${signed.reveal()}`);
}

/**
 * The id a presented text names, when it is a standing invite's text under
 * this key; `credential_invalid` for anything else, a text without the mark
 * and a role invite's or an enrolment code's text among them, since the code
 * covers the kind. Whether an invite of that id was issued is the join's to
 * judge.
 */
export async function readStandingInviteText(
  key: CredentialKey,
  presented: Secret<string>,
): Promise<Result<StandingInviteId, CredentialInvalid>> {
  const text = presented.reveal();
  if (!text.startsWith(STANDING_INVITE_MARK)) return err({ code: "credential_invalid" });
  return key.verify({
    kind: "standing_invite",
    text: new Secret(text.slice(STANDING_INVITE_MARK.length)),
    subject: standingInviteId,
  });
}

/** One join as the invite's stream recorded it, with when. */
export type StandingJoin = StandingInviteRedeemedPayload & { readonly at: Instant };

/**
 * Each status carries only what exists in it. `lastJoins` keeps the last
 * join at each position, which is all a decision or the fold reads: a
 * session this invite bound is the last join's, since a position's
 * generations only grow, and the list of every join would make a rebuild
 * copy it at each join, quadratic over an invite that lives for months.
 * `revoked` is there once an owner revoked the invite, or a
 * replacement did. Expiry is a conclusion from `expiresAt`, judged at each
 * join, and no state.
 */
export type StandingInviteState =
  | { readonly status: "absent" }
  | ({ readonly status: "issued" } & StandingInviteIssuedPayload & {
        readonly id: StandingInviteId;
        readonly lastJoins: Readonly<Partial<Record<PositionId, StandingJoin>>>;
        readonly revoked?: StandingInviteRevoke;
      });

/**
 * How an invite came to admit nobody new: its owner revoked it, or the
 * issue of `replacedBy` did, and that one, since the owners' ruling on
 * PR #513, may follow an owner's revoke, kept as `revoked`. A replaced
 * invite is never revoked again, so a chain has one newest invite.
 */
export type StandingInviteRevoke =
  | { readonly kind: "revoked"; readonly by: string; readonly at: Instant }
  | {
      readonly kind: "replaced";
      readonly by: string;
      readonly at: Instant;
      readonly replacedBy: StandingInviteId;
      /** The owner's revoke this replacement followed, when one did. */
      readonly revoked?: { readonly by: string; readonly at: Instant };
    };

/** What an owner asks an invite to cover: one position by its key, or a role in a team for some seats. */
export type StandingInviteAsked =
  | { readonly kind: "group"; readonly group: GroupKey; readonly seats?: number; readonly direct?: "allowed" }
  | {
      readonly kind: "position";
      readonly position: PositionKey;
      /** The issuer's word that the position's role may direct: needed only for a role that holds a `direct` grant. */
      readonly direct?: "allowed";
    }
  | {
      readonly kind: "role";
      readonly team: TeamPath;
      readonly role: RoleName;
      /** The most of the role's positions the invite's chain may hold at once: 1 when absent. */
      readonly seats?: number;
      /** The issuer's word that the role may direct: needed only for a role that holds a `direct` grant, and only with one seat. */
      readonly direct?: "allowed";
    };

/**
 * Issue a standing invite in `topology`, covering what `covers` asks, lasting
 * `lifetime` from the call's time (90 days when absent). `replaces` names the
 * invite it replaces, whose issue revokes that one.
 */
export type IssueStandingInvite = Command & {
  readonly topology: TopologyName;
  readonly covers: StandingInviteAsked;
  readonly lifetime?: Duration;
  readonly replaces?: StandingInviteId;
  readonly issuedBy: Issuer;
};

/**
 * The command as handled: with the id of the invite to issue, which names its
 * stream before anything is loaded, and, for a replacement, what the issue of
 * the replaced invite recorded, read first so the handler can declare those
 * streams too: the chain it replaced in turn and the positions it covers,
 * both empty for an invite never issued.
 */
export type IssueStandingInviteAs = IssueStandingInvite & {
  readonly invite: StandingInviteId;
  readonly replacing?: { readonly chain: readonly StandingInviteId[]; readonly positions: readonly PositionId[] };
};

/**
 * The invite a replacement names, as an issue reads it: its model, the models
 * of the invites it replaced in turn, newest first, and the positions it
 * covers as they stand, in the order its issue recorded them.
 */
export type StandingReplaced = {
  readonly invite: StandingInvite;
  readonly chain: readonly StandingInvite[];
  readonly positions: readonly Position[];
};

export type StandingInviteIssueError =
  /** The person issuing is neither an owner nor an admin of the topology the command names. */
  | { readonly code: "standing_invite_not_owner" }
  /** The invite named to replace was never issued, or is another topology's, which the answer does not tell apart. */
  | { readonly code: "standing_invite_unknown" }
  /** The invite named to replace was replaced already: a chain has one newest invite. */
  | { readonly code: "standing_invite_already_replaced" }
  /**
   * The invite asked for covers other places than the one it replaces:
   * another kind of cover, or another position, team or role.
   */
  | { readonly code: "standing_invite_replacement_elsewhere" }
  /**
   * The invite asked for covers the same places but not every position the
   * replaced one recorded that is not retired: `positions` are their keys.
   * Each is in practice draining, its position taken out of the role by an
   * apply, and stops counting once its session hands over, an owner ends
   * the drain or the drain's limit passes.
   */
  | { readonly code: "standing_invite_positions_left_out"; readonly positions: readonly PositionKey[] }
  /**
   * The chain holds more seats than the invite asked for allows (the owners'
   * ruling, 28 Dec 2026): `positions` are the keys of the positions its
   * sessions hold, present or silent. A draining one is never among them,
   * since a replacement that leaves it out is refused first. No session is
   * ended to make room.
   */
  | { readonly code: "standing_invite_seats_held"; readonly positions: readonly PositionKey[] }
  /**
   * No longer decided: an issue refused a replacement this way until the
   * chain was built (#493). Kept so an outcome stored under that refusal
   * still reads back, since stored outcomes are kept for good.
   */
  | { readonly code: "standing_invite_replacement_not_built" }
  /**
   * No longer decided: an invite its owner revoked may be replaced since the
   * owners' ruling on PR #513. Kept so an outcome stored under that refusal
   * by any earlier code still reads back.
   */
  | { readonly code: "standing_invite_already_revoked" }
  /** The topology was never applied, or holds no position of the role in the team. */
  | { readonly code: "group_unknown" }
  | { readonly code: "role_unknown" }
  /** The topology was never applied, or holds no position by the key asked for. */
  | { readonly code: "position_unknown" }
  /** The seats asked for are outside 1 to the number of the role's positions in the team. */
  | { readonly code: "standing_invite_seats_out_of_range" }
  /** The lifetime asked for is outside a minute to 365 days. */
  | { readonly code: "standing_invite_lifetime_out_of_range" }
  /**
   * The role holds a `direct` grant and the issuer did not give the word for
   * it, `direct: "allowed"`, on either kind of cover.
   */
  | { readonly code: "standing_invite_direct_not_allowed" };

/**
 * Why an invite is not one a replacement may revoke: what an issue that
 * names it is refused first. One its owner revoked may still be replaced.
 */
export type StandingInviteReplaceRefusal = {
  readonly code: "standing_invite_unknown" | "standing_invite_already_replaced";
};

/** A refusal to issue as the invite decides and stores it: the error, with the id of the person who asked. */
export type IssueStandingInviteRefusal = StandingInviteIssueError & { readonly issuer: string };

const refusedIssuer = z.string().refine(isPersonId, "not a person's id");
export const issueStandingInviteRefusal: z.ZodType<IssueStandingInviteRefusal> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("standing_invite_not_owner"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_already_replaced"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_replacement_elsewhere"), issuer: refusedIssuer }),
  z.strictObject({
    code: z.literal("standing_invite_positions_left_out"),
    issuer: refusedIssuer,
    positions: z.array(storedPositionKey).min(1),
  }),
  z.strictObject({
    code: z.literal("standing_invite_seats_held"),
    issuer: refusedIssuer,
    positions: z.array(storedPositionKey).min(1),
  }),
  // No longer decided (#493), and still read back from an outcome stored before.
  z.strictObject({ code: z.literal("standing_invite_replacement_not_built"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_already_revoked"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("group_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("role_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("position_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_seats_out_of_range"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_lifetime_out_of_range"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_direct_not_allowed"), issuer: refusedIssuer }),
]);

/**
 * Revoke the invite `invite` of `topology` for new joins. Its role bindings judge who
 * may: the handler declares the bindings' stream from it before anything is
 * loaded, so the decision checks it against the invite's own.
 */
export type RevokeStandingInvite = Command & {
  readonly topology: TopologyName;
  readonly invite: StandingInviteId;
  readonly revokedBy: Issuer;
};

/**
 * The model's refusals of a revoke, which `revokeStandingInvite` returns. The
 * route, in `RevokeStandingInviteRefusalAnswer`, answers its own codes for two
 * of them, `standing_invite_invalid` and `standing_invite_revoked`, since those
 * are a join's too, where the invite is the credential, and gives
 * `standing_invite_not_owner` unchanged.
 */
export type RevokeStandingInviteError =
  /** No invite of that id was issued, or the invite is another topology's, which the answer does not tell apart. */
  | { readonly code: "standing_invite_invalid" }
  /** The person revoking is neither an owner nor an admin of the invite's topology now. */
  | { readonly code: "standing_invite_not_owner" }
  /** The invite was revoked already. */
  | { readonly code: "standing_invite_revoked" };

/** A refusal to revoke as stored: the error, with the invite's id, which is not secret, and who asked. */
export type RevokeStandingInviteRefusal = RevokeStandingInviteError & {
  readonly invite: StandingInviteId;
  readonly issuer: string;
};

const refusedInvite = z.string().transform((input, context) => {
  const made = standingInviteId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});
export const revokeStandingInviteRefusal: z.ZodType<RevokeStandingInviteRefusal> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("standing_invite_invalid"), invite: refusedInvite, issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_not_owner"), invite: refusedInvite, issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("standing_invite_revoked"), invite: refusedInvite, issuer: refusedIssuer }),
]);

/**
 * Join by the invite `invite` of `topology`, whose role bindings and grants
 * judge the issuer and the role, which the decision checks against the
 * invite's own. `positions` are the invite's own, as its issue
 * recorded them, which the operation read so the handler can declare their
 * streams; none when no invite of that id exists. `harness` is the harness id
 * the join gave, with the variable it came from, absent when it gave none.
 * `kept` is the session the CLI keeps for this topology under that harness
 * id, if any, which the join binds nothing for when it is still this
 * invite's current session of the same harness.
 */
export type JoinStandingInvite = Command & {
  readonly topology: TopologyName;
  readonly invite: StandingInviteId;
  readonly positions: readonly PositionId[];
  /** The invites this one replaced, newest first, as its issue recorded them; none for an invite never issued. */
  readonly chain: readonly StandingInviteId[];
  readonly harness?: StandingJoinHarness;
  readonly kept?: { readonly position: PositionId; readonly generation: number };
};

/** One covered position as a join reads it: its model, and its last contact from `last_heard`. */
export type StandingSeat = { readonly position: Position; readonly heard: LastHeard | undefined };

/** What a join reads besides the invite: its seats in the order the issue recorded, its chain, and what judges the issuer and the role. */
export type StandingJoinReads = {
  readonly opening?: { readonly position: PositionId; readonly count: number; readonly named: boolean };
  readonly seats: readonly StandingSeat[];
  /** The invites of its chain, in the order the command names them: whose joins count as this invite's own. */
  readonly chain: readonly StandingInvite[];
  /** The role bindings of the invite's topology: the issuer must still own it. */
  readonly bindings: RoleBindings;
  /** Whether the issuer can still sign in, as the host's identity said; a directory that does not answer throws before this. */
  readonly issuer: PersonSignIn;
  /** The invite's topology as applied now, whose grants say whether the role may direct. */
  readonly topology: Topology;
};

export type JoinStandingInviteError =
  | { readonly code: "position_names_exhausted" }
  /** No invite of that id was issued, or the invite is another topology's, which the answer does not tell apart. */
  | { readonly code: "standing_invite_invalid" }
  /** An owner revoked the invite, or a replacement did: it admits nobody new. */
  | { readonly code: "standing_invite_revoked" }
  /** The call's time is at or past the invite's expiry. */
  | { readonly code: "standing_invite_expired" }
  /** The issuer may no longer manage the topology, or no longer counts as a person who can sign in. */
  | { readonly code: "standing_invite_issuer_gone" }
  /** The session the CLI keeps is this invite's current session of the same harness: nothing is bound. */
  | { readonly code: "standing_invite_already_joined"; readonly position: PositionId; readonly generation: number }
  /** Every position the invite covers is retired, or the topology no longer has it. */
  | { readonly code: "standing_invite_outdated" }
  /** The role may direct now, by a later apply, and the invite was issued without the issuer's word for that. */
  | { readonly code: "standing_invite_direct_not_allowed" }
  /**
   * No seat is left by the rules, and the refusal says when or why: the first
   * whole minute a join could succeed, or the reason none is known.
   */
  | ({ readonly code: "standing_invite_no_position" } & StandingNoPositionWhen)
  /** A retry whose join's seat is no longer that join's: the next join is a new one. */
  | { readonly code: "standing_invite_join_lapsed" };

/**
 * When a join refused for want of a seat could succeed. `retryAt` is the first
 * whole minute that a present session of the chain falls silent, or, where a
 * covered position is free and only the count of seats stops the join, that a
 * draining seat's drain expires by the limit its apply gave. A drain's end
 * alone gives no place, since it retires its position, and a drain is over at
 * its limit though its alarm runs later. With no minute, `reason` says why:
 * a draining seat of the chain, another credential, or an invite that
 * expires before the minute.
 */
export type StandingNoPositionWhen = { readonly retryAt: Instant } | { readonly reason: StandingNoPositionReason };

/** Why a join refused for want of a seat gives no minute. */
export type StandingNoPositionReason = "chain_draining" | "held_by_another_credential" | "invite_expires_first";

/** A refusal to join as stored: the error, with the invite's id, which is not secret. */
export type JoinStandingInviteRefusal = JoinStandingInviteError & { readonly invite: StandingInviteId };

// A discriminated union takes one option per code, so the two shapes of a
// refusal for want of a seat sit beside it.
export const joinStandingInviteRefusal: z.ZodType<JoinStandingInviteRefusal> = z.union([
  z.strictObject({ code: z.literal("standing_invite_no_position"), invite: refusedInvite, retryAt: storedInstant }),
  z.strictObject({
    code: z.literal("standing_invite_no_position"),
    invite: refusedInvite,
    reason: z.enum(["chain_draining", "held_by_another_credential", "invite_expires_first"]),
  }),
  z.discriminatedUnion("code", [
    z.strictObject({ code: z.literal("position_names_exhausted"), invite: refusedInvite }),
    z.strictObject({ code: z.literal("standing_invite_invalid"), invite: refusedInvite }),
    z.strictObject({ code: z.literal("standing_invite_revoked"), invite: refusedInvite }),
    z.strictObject({ code: z.literal("standing_invite_expired"), invite: refusedInvite }),
    z.strictObject({ code: z.literal("standing_invite_issuer_gone"), invite: refusedInvite }),
    z.strictObject({
      code: z.literal("standing_invite_already_joined"),
      invite: refusedInvite,
      position: storedPositionId,
      generation: z.int().min(1),
    }),
    z.strictObject({ code: z.literal("standing_invite_outdated"), invite: refusedInvite }),
    z.strictObject({ code: z.literal("standing_invite_direct_not_allowed"), invite: refusedInvite }),
    z.strictObject({ code: z.literal("standing_invite_join_lapsed"), invite: refusedInvite }),
  ]),
]);

type Decision<
  V extends StandingInviteIssued | StandingInviteRedeemed | StandingInviteRevoked,
  E extends DomainError,
> = Result<readonly V[], E>;

export class StandingInvite {
  static readonly streamKind: string = "standing-invite";
  static readonly events: z.ZodType<EventBody<StandingInviteEvent>> = standingInviteEvents;

  readonly state: StandingInviteState;

  private constructor(state: StandingInviteState) {
    this.state = state;
  }

  static stream(id: StandingInviteId): StreamRef {
    return { kind: StandingInvite.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<StandingInviteEvent>[]): StandingInvite {
    // Only this fold owns the index until it returns. A group may have
    // opened many more positions over its lifetime than it has seats.
    const lastJoins: Partial<Record<PositionId, StandingJoin>> = {};
    const folded = events.reduce(
      (invite, event) => invite.#evolve(event, lastJoins),
      new StandingInvite({ status: "absent" }),
    );
    Object.freeze(lastJoins);
    return folded;
  }

  /**
   * Issue this invite, with `bindings` and `topology`, the role bindings and
   * the applied topology the command names, and `replaced`, the invite it
   * replaces as read, given exactly when the command names one. Judged as a
   * role invite is: one who holds neither role is `standing_invite_not_owner`
   * and learns nothing of the topology; then the invite it replaces, never
   * issued or another topology's, then replaced already (one its owner
   * revoked is judged as an expired one is), so an owner learns of it before anything is judged of what they
   * asked; then the role or the position, the seats, the lifetime and
   * whether the role may direct; and last, for a replacement, the places it
   * covers and the seats its chain holds.
   *
   * A replacement records the whole chain: the invite it replaces, then
   * every invite that one replaced in turn. The invite it replaces is
   * revoked by that invite's own {@link StandingInvite.replace}, through the
   * policy `revokeReplacedInvite` in the same transaction.
   */
  issue(
    command: IssueStandingInviteAs,
    {
      bindings,
      topology,
      replaced,
    }: { readonly bindings: RoleBindings; readonly topology: Topology; readonly replaced?: StandingReplaced },
    context: CallContext,
  ): Decision<StandingInviteIssued, IssueStandingInviteRefusal> {
    switch (this.state.status) {
      case "absent":
        break;
      case "issued":
        // The id came from the call context, which gives a new one every call.
        throw new Error(
          `StandingInvite ${command.invite} is already issued: the call context gave an id already in use`,
        );
      default:
        return unreachable(this.state);
    }
    if ((command.replaces === undefined) !== (replaced === undefined)) {
      throw new Error(
        `IssueStandingInvite ${command.invite} names a replaced invite without reading it, or reads one it names not`,
      );
    }
    const issuer = command.issuedBy.id;
    if (!bindings.mayManage(issuer)) return err({ code: "standing_invite_not_owner", issuer });
    const old = replaced === undefined ? undefined : replaced.invite.#replaceable(command, replaced, context.now);
    if (old !== undefined && !old.ok) return err({ ...old.error, issuer });
    const covered = coveredBy(topology, command.covers);
    if (!covered.ok) return err({ code: covered.error.code, issuer });
    const lifetime = command.lifetime ?? STANDING_INVITE_LIFETIME_DEFAULT;
    if (lifetime < STANDING_INVITE_LIFETIME_MIN || lifetime > STANDING_INVITE_LIFETIME_MAX) {
      return err({ code: "standing_invite_lifetime_out_of_range", issuer });
    }
    const { covers, team, role } = covered.value;
    if (mayDirect(topology, { team, role }) && !directAllowed(covers)) {
      return err({ code: "standing_invite_direct_not_allowed", issuer });
    }
    if (old !== undefined) {
      const { seats } = old.value;
      if (!samePlaces(old.value.covers, covers)) return err({ code: "standing_invite_replacement_elsewhere", issuer });
      const asked = coveredPositions(covers);
      const left = seats.flatMap((seat) =>
        covers.kind === "group" || seat.kind === "gone" || asked.includes(seat.id)
          ? []
          : [positionKeyOf(seat.position)],
      );
      if (left.length > 0) return err({ code: "standing_invite_positions_left_out", issuer, positions: left });
      // Every seat a session of the chain holds. A draining one would count as a join counts it, but none is left
      // here: its position was taken out of the role, so the replacement covers it not and was refused above.
      const held = seats.flatMap((seat) => (seat.kind === "ours" ? [positionKeyOf(seat.position)] : []));
      if (held.length > seatLimit(covers)) return err({ code: "standing_invite_seats_held", issuer, positions: held });
    }
    const payload: StandingInviteIssuedPayload = {
      topology: command.topology,
      covers,
      expiresAt: addDuration(context.now, lifetime),
      // Copied field by field: the event's schema is strict, and a key the
      // caller's object happened to carry would make the stream unloadable.
      issuedBy: { kind: "person", id: issuer },
      replaces: old === undefined ? [] : [old.value.id, ...old.value.chain],
    };
    readBack({ type: "StandingInviteIssued", v: 2, payload }, "IssueStandingInvite");
    const issued: StandingInviteIssued = {
      type: "StandingInviteIssued",
      v: 2,
      stream: StandingInvite.stream(command.invite),
      assertedBy: { kind: "person", id: issuer },
      occurredAt: context.now,
      commandId: command.commandId,
      payload,
    };
    return ok([issued]);
  }

  /**
   * Revoke this invite as replaced by `replacedBy`, whose issue by
   * `revokedBy` in `topology` named it to replace. The issue judged this
   * invite in its own transaction, which this runs in, so a refusal here
   * is a bug in what calls it: one never issued, or another topology's, is
   * unknown, and one replaced already is refused as the issue would have
   * been. One its owner revoked is replaced after that revoke, which it
   * keeps.
   */
  replace(
    command: {
      readonly commandId: CommandId;
      readonly topology: TopologyName;
      readonly replacedBy: StandingInviteId;
      readonly revokedBy: RecordedPerson;
    },
    context: CallContext,
  ): Decision<StandingInviteRevoked, StandingInviteReplaceRefusal> {
    const state = this.state;
    switch (state.status) {
      case "absent":
        return err({ code: "standing_invite_unknown" });
      case "issued":
        break;
      default:
        return unreachable(state);
    }
    if (state.topology !== command.topology) return err({ code: "standing_invite_unknown" });
    if (state.revoked?.kind === "replaced") return err({ code: "standing_invite_already_replaced" });
    // Copied field by field, as the issue's payload is.
    const payload = {
      revokedBy: { kind: "person", id: command.revokedBy.id },
      replacedBy: command.replacedBy,
    } as const;
    readBack({ type: "StandingInviteRevoked", v: 1, payload }, "ReplaceStandingInvite");
    return ok([
      {
        type: "StandingInviteRevoked",
        v: 1,
        stream: StandingInvite.stream(state.id),
        assertedBy: { kind: "person", id: command.revokedBy.id },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  // Whether this invite may be replaced by the issue `command`, with the
  // chain and positions `replaced` read for it: never issued or another
  // topology's is unknown, as a revoke answers, and one replaced already has
  // its newest invite. One an owner revoked is judged as an expired one is,
  // since an owner who revokes a leaked text first and issues second must
  // still find the seats its sessions hold (the owners' ruling on PR #513). What it may be
  // replaced with gives what the issue judges: what it covers, its id and
  // chain, and how each of its positions stands, with the sessions of its
  // whole chain counted as its own.
  #replaceable(
    command: IssueStandingInviteAs,
    replaced: StandingReplaced,
    now: Instant,
  ): Result<
    {
      readonly id: StandingInviteId;
      readonly chain: readonly StandingInviteId[];
      readonly covers: StandingInviteTarget;
      readonly seats: readonly Seat[];
    },
    StandingInviteReplaceRefusal
  > {
    const reading = command.replacing;
    if (reading === undefined)
      throw new Error(`IssueStandingInvite ${command.invite} reads a replaced invite it read nothing of`);
    const state = this.state;
    switch (state.status) {
      case "absent":
        if (reading.chain.length > 0 || reading.positions.length > 0 || replaced.chain.length > 0) {
          throw new Error(
            `IssueStandingInvite names a chain or positions for ${command.replaces}, which was never issued`,
          );
        }
        return err({ code: "standing_invite_unknown" });
      case "issued":
        break;
      default:
        return unreachable(state);
    }
    if (state.id !== command.replaces) {
      throw new Error(`IssueStandingInvite names ${command.replaces} to replace and read invite ${state.id}`);
    }
    const recorded = state.covers.kind === "group" ? reading.positions : coveredPositions(state.covers);
    if (
      !sameIds(reading.chain, state.replaces) ||
      !sameIds(
        replaced.chain.map((each) => each.#issuedId()),
        state.replaces,
      ) ||
      !sameIds(reading.positions, recorded) ||
      replaced.positions.length !== recorded.length
    ) {
      throw new Error(`IssueStandingInvite read another chain or other positions than invite ${state.id} recorded`);
    }
    if (state.topology !== command.topology) return err({ code: "standing_invite_unknown" });
    if (state.revoked?.kind === "replaced") return err({ code: "standing_invite_already_replaced" });
    const seats = replaced.positions.map((position, index) =>
      this.#seat({ position, heard: undefined }, recorded[index], now, replaced.chain),
    );
    return ok({ id: state.id, chain: state.replaces, covers: state.covers, seats });
  }

  // The revoke `event` makes of this invite's: an owner's revoke, or a
  // replacement, which may follow an owner's revoke and nothing else. A
  // second owner's revoke, or anything after a replacement, is impossible,
  // since each decision refuses it.
  #revokedBy(event: StoredEvent<StandingInviteRevoked>, at: string): StandingInviteRevoke {
    const earlier = this.state.status === "issued" ? this.state.revoked : undefined;
    const by = event.payload.revokedBy.id;
    const replacedBy = event.payload.replacedBy;
    if (replacedBy === undefined) {
      if (earlier !== undefined)
        throw new Error(`StandingInviteRevoked by an owner follows an invite revoked already, ${at}`);
      return { kind: "revoked", by, at: event.occurredAt };
    }
    if (earlier?.kind === "replaced") {
      throw new Error(`StandingInviteRevoked replacing an invite follows one replaced already, ${at}`);
    }
    return {
      kind: "replaced",
      by,
      at: event.occurredAt,
      replacedBy,
      ...(earlier === undefined ? {} : { revoked: { by: earlier.by, at: earlier.at } }),
    };
  }

  // This invite's id, for one read as part of a chain, which was issued since a later invite recorded it.
  #issuedId(): StandingInviteId {
    if (this.state.status !== "issued") throw new Error("An invite of a chain was read as never issued");
    return this.state.id;
  }

  /**
   * Revoke this invite for new joins, by an owner or admin of its topology now. The
   * sessions that joined by it stay: ending them is for the second step.
   */
  revoke(
    command: RevokeStandingInvite,
    bindings: RoleBindings,
    context: CallContext,
  ): Decision<StandingInviteRevoked, RevokeStandingInviteRefusal> {
    const invite = command.invite;
    const issuer = command.revokedBy.id;
    switch (this.state.status) {
      case "absent":
        return err({ code: "standing_invite_invalid", invite, issuer });
      case "issued":
        break;
      default:
        return unreachable(this.state);
    }
    // Another topology's invite is not one this topology's owners or admins may judge,
    // and the answer does not say that it exists.
    if (this.state.topology !== command.topology) return err({ code: "standing_invite_invalid", invite, issuer });
    if (!bindings.mayManage(issuer)) return err({ code: "standing_invite_not_owner", invite, issuer });
    if (this.state.revoked !== undefined) return err({ code: "standing_invite_revoked", invite, issuer });
    const payload = { revokedBy: { kind: "person", id: issuer } } as const;
    readBack({ type: "StandingInviteRevoked", v: 1, payload }, "RevokeStandingInvite");
    return ok([
      {
        type: "StandingInviteRevoked",
        v: 1,
        stream: StandingInvite.stream(invite),
        assertedBy: { kind: "person", id: issuer },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Join by this invite at the call's time, by the design's rules. Judged in
   * this order: an invite never issued or another topology's, then revoked, then expired, then an
   * issuer who may no longer manage the topology or cannot sign in, so a credential
   * that admits nobody tells nothing of the seats; then the kept session,
   * which binds nothing when it is still this invite's current session of
   * the same harness; then an invite whose every position is retired or gone;
   * then a role that may direct now without the issuer's word; then the seat:
   *
   * 1. the seat whose session this invite bound under the same harness id
   *    from the same variable, silent past the presence window, the one heard
   *    from last when there are two;
   * 2. else the first free position, created and never bound, while the
   *    invite's sessions hold fewer positions than its seats, draining ones
   *    included;
   * 3. else the seat of this invite's session silent longest;
   *
   * and never a present, draining or retired position, nor one another
   * credential's session holds. A binding counts as heard from at the
   * instant it was made until its first contact.
   */
  join(
    command: JoinStandingInvite,
    reads: StandingJoinReads,
    context: CallContext,
  ): Decision<StandingInviteRedeemed, JoinStandingInviteRefusal> & { readonly retire?: PositionId } {
    const invite = command.invite;
    switch (this.state.status) {
      case "absent":
        if (command.positions.length > 0 || command.chain.length > 0 || reads.chain.length > 0) {
          throw new Error(`JoinStandingInvite names positions or a chain for invite ${invite}, which was never issued`);
        }
        return err({ code: "standing_invite_invalid", invite });
      case "issued":
        break;
      default:
        return unreachable(this.state);
    }
    const state = this.state;
    // Judged by another topology's bindings and grants, the join could admit
    // what this one's would refuse; the answer does not say the invite exists.
    if (state.topology !== command.topology) return err({ code: "standing_invite_invalid", invite });
    const recorded = state.covers.kind === "group" ? command.positions : coveredPositions(state.covers);
    if (
      command.positions.length !== recorded.length ||
      reads.seats.length !== recorded.length ||
      command.positions.some((each, index) => each !== recorded[index])
    ) {
      throw new Error(`JoinStandingInvite names other positions than invite ${invite} recorded`);
    }
    if (
      !sameIds(command.chain, state.replaces) ||
      !sameIds(
        reads.chain.map((each) => each.#issuedId()),
        state.replaces,
      )
    ) {
      throw new Error(`JoinStandingInvite names another chain than invite ${invite} recorded`);
    }
    if (state.revoked !== undefined) return err({ code: "standing_invite_revoked", invite });
    if (context.now >= state.expiresAt) return err({ code: "standing_invite_expired", invite });
    if (!reads.bindings.mayManage(state.issuedBy.id) || reads.issuer !== "signs_in") {
      return err({ code: "standing_invite_issuer_gone", invite });
    }
    const group = state.covers.kind === "group" ? currentGroup(reads.topology, state.covers.group) : undefined;
    if (
      state.covers.kind === "group" &&
      (!group || group.role !== state.covers.role || group.appliedIn !== state.covers.appliedIn)
    )
      return err({ code: "standing_invite_outdated", invite });
    if (group && mayDirect(reads.topology, group) && !directAllowed(state.covers))
      return err({ code: "standing_invite_direct_not_allowed", invite });
    const seats = reads.seats.map((seat, index) => this.#seat(seat, recorded[index], context.now, reads.chain));
    const kept = command.kept;
    if (kept !== undefined) {
      // A kept session that is draining is answered with its own seat too, so
      // that it learns of its drain and hands over, never with a second seat.
      const own = seats.find(
        (seat) =>
          (seat.kind === "ours" || seat.kind === "draining") &&
          seat.id === kept.position &&
          seat.generation === kept.generation &&
          sameHarness(seat.harness, command.harness),
      );
      if (own !== undefined) {
        return err({
          code: "standing_invite_already_joined",
          invite,
          position: kept.position,
          generation: kept.generation,
        });
      }
    }
    if (!group && seats.every((seat) => seat.kind === "gone")) return err({ code: "standing_invite_outdated", invite });
    if (
      state.covers.kind !== "group" &&
      mayDirect(reads.topology, coveredRole(state.covers, reads.seats)) &&
      !directAllowed(state.covers)
    ) {
      return err({ code: "standing_invite_direct_not_allowed", invite });
    }
    const opening = reads.opening;
    if (group && !opening) throw new Error("Missing group opening");
    const available = group && opening && opening.count < group.up_to ? opening.position : undefined;
    const taken = this.#choose(seats, command.harness, seatLimit(state.covers), available);
    if (taken === undefined) {
      // A present seat comes free when its session falls silent. A drain's
      // end retires its position, so it frees only a seat in the count, which
      // a join can use only while a free position waits for it.
      const freeWaits = seats.some((seat) => seat.kind === "free");
      const frees = seats.flatMap((seat) => {
        if (seat.kind === "ours") return [presenceEnds(seat.lastHeardAt)];
        if (freeWaits && seat.kind === "draining" && seat.drainEndsBy !== undefined) {
          return [drainDueAt(seat.drainEndsBy)];
        }
        return [];
      });
      const earliest = frees.reduce<Instant | undefined>(
        (least, each) => (least === undefined || each < least ? each : least),
        undefined,
      );
      if (earliest !== undefined) {
        const retryAt = wholeMinuteFrom(earliest);
        // A join at or past the expiry is refused as expired, whatever it finds.
        if (retryAt >= state.expiresAt) {
          return err({ code: "standing_invite_no_position", invite, reason: "invite_expires_first" });
        }
        return err({ code: "standing_invite_no_position", invite, retryAt });
      }
      const draining = seats.some((seat) => seat.kind === "draining");
      return err({
        code: "standing_invite_no_position",
        invite,
        reason: draining ? "chain_draining" : "held_by_another_credential",
      });
    }
    // Only a returning harness may inherit a group seat. Replacing a different
    // session retires its position and binds generation one on a fresh stream.
    const retire =
      group && taken.kind === "ours" && !sameHarness(taken.harness, command.harness) ? taken.id : undefined;
    const returning = taken.kind === "ours" && retire === undefined ? taken : undefined;
    if (group && !returning && !opening?.named) return err({ code: "position_names_exhausted", invite });
    const payload: StandingInviteRedeemedPayload = {
      position: retire && opening ? opening.position : taken.id,
      generation: returning ? returning.generation + 1 : 1,
      // Field by field: the event's schema is strict.
      ...(command.harness === undefined
        ? {}
        : { harness: { variable: command.harness.variable, id: command.harness.id } }),
      ...(returning === undefined
        ? {}
        : {
            replaced: {
              generation: returning.generation,
              // Only a contact is recorded: a session never heard from has none.
              ...(returning.heardAt === undefined ? {} : { lastHeardAt: returning.heardAt }),
            },
          }),
    };
    readBack({ type: "StandingInviteRedeemed", v: 1, payload }, "JoinStandingInvite");
    const redeemed: StandingInviteRedeemed = {
      type: "StandingInviteRedeemed",
      v: 1,
      stream: StandingInvite.stream(invite),
      assertedBy: { kind: "control_plane" },
      occurredAt: context.now,
      commandId: command.commandId,
      payload,
    };
    return { ...ok([redeemed]), ...(retire === undefined ? {} : { retire }) };
  }

  /**
   * Whether a retry of a join that got `joined` still stands: the retry names
   * the invite's own topology, as the join did, the invite is neither revoked
   * nor expired, and `position`'s current session is still
   * the one that join bound, by this invite, draining or not, until its
   * drain's limit has passed, as report-in's retry gives a draining session
   * back (#257), so that a session whose answer was lost learns of its drain
   * and hands over. Anything else is
   * `standing_invite_invalid`, `standing_invite_revoked`, `standing_invite_expired` or
   * `standing_invite_join_lapsed`, and the next join is a new one.
   */
  retryStands(
    {
      topology,
      joined,
      position,
    }: { readonly topology: TopologyName; readonly joined: StandingInviteRedeemedPayload; readonly position: Position },
    context: CallContext,
  ): Result<void, JoinStandingInviteRefusal> {
    if (this.state.status !== "issued") throw new Error("A join was stored for an invite never issued");
    const invite = this.state.id;
    // As for a join: another topology's invite is not one its owners judge, and the answer does not say it exists.
    if (this.state.topology !== topology) return err({ code: "standing_invite_invalid", invite });
    if (this.state.revoked !== undefined) return err({ code: "standing_invite_revoked", invite });
    if (context.now >= this.state.expiresAt) return err({ code: "standing_invite_expired", invite });
    const held = position.state;
    const session =
      held.status === "bound" ||
      (held.status === "draining" && (held.drainEndsBy === undefined || context.now < drainDueAt(held.drainEndsBy)))
        ? held.session
        : undefined;
    const current =
      session !== undefined &&
      session.generation === joined.generation &&
      session.boundBy.kind === "standing_invite" &&
      session.boundBy.id === invite;
    return current ? ok(undefined) : err({ code: "standing_invite_join_lapsed", invite });
  }

  // How a join sees one covered position. `ours` is a session this invite or
  // one of its `chain` bound, with the harness its join gave and when it was
  // last heard from, its binding's instant until its first contact.
  #seat(seat: StandingSeat, id: PositionId | undefined, now: Instant, chain: readonly StandingInvite[]): Seat {
    if (id === undefined) throw new Error("A seat was read for no recorded position");
    const { position, heard } = seat;
    const state = position.state;
    switch (state.status) {
      case "absent":
      case "retired":
        return { kind: "gone", id, position };
      case "created":
        return { kind: "free", id, position };
      case "draining": {
        // A drain is over once its limit has passed, as the alarm that
        // expires it reckons, though that alarm may run later: the position
        // is then as good as retired, and holds no seat.
        if (state.drainEndsBy !== undefined && now >= drainDueAt(state.drainEndsBy)) {
          return { kind: "gone", id, position };
        }
        // Until then its session holds the seat, so a session of this invite
        // there still counts against the invite's seats.
        const join = this.#joinOf(id, state.session, chain);
        if (join === undefined) return { kind: "held", id, position };
        return {
          kind: "draining",
          id,
          position,
          generation: state.session.generation,
          ...(state.drainEndsBy === undefined ? {} : { drainEndsBy: state.drainEndsBy }),
          ...(join.harness === undefined ? {} : { harness: join.harness }),
        };
      }
      case "bound": {
        const { session } = state;
        if (heard !== undefined && heard.position !== id) {
          throw new Error(`A contact of position ${heard.position} was read for the seat of position ${id}`);
        }
        if (heard !== undefined && heard.generation > session.generation) {
          throw new Error(
            `Position ${id} was heard from in generation ${heard.generation}, past its binding's ${session.generation}`,
          );
        }
        const join = this.#joinOf(id, session, chain);
        if (join === undefined) return { kind: "held", id, position };
        const heardAt = heard !== undefined && heard.generation === session.generation ? heard.at : undefined;
        const lastHeardAt = heardAt ?? session.boundAt;
        return {
          kind: "ours",
          id,
          position,
          generation: session.generation,
          lastHeardAt,
          ...(heardAt === undefined ? {} : { heardAt }),
          present: now < presenceEnds(lastHeardAt),
          ...(join.harness === undefined ? {} : { harness: join.harness }),
        };
      }
      default:
        return unreachable(state);
    }
  }

  // The join of this invite or of one of its `chain` that bound `session` at
  // position `id`, if one did: the policy binds that generation in the join's
  // own transaction, so the join is what makes the session the chain's. Each
  // invite of the chain is judged alone, since each keeps its own joins. At
  // most one can answer: a session has one source, and every other invite
  // that recorded a join of it throws in `#ownJoin`, so two invites claiming
  // one binding never reach a choice between them.
  #joinOf(id: PositionId, session: BoundSession, chain: readonly StandingInvite[]): StandingJoin | undefined {
    const joins = [this, ...chain].flatMap((invite) => {
      const join = invite.#ownJoin(id, session);
      return join === undefined ? [] : [join];
    });
    return joins[0];
  }

  // The join of this invite alone that bound `session` at position `id`, if one did.
  #ownJoin(id: PositionId, session: BoundSession): StandingJoin | undefined {
    if (this.state.status !== "issued") throw new Error("A seat was read for an invite never issued");
    const last = this.state.lastJoins[id];
    if (last !== undefined && last.generation > session.generation) {
      throw new Error(
        `Position ${id}'s session is generation ${session.generation}, older than invite ${this.state.id}'s join of ${last.generation}`,
      );
    }
    const join = last?.generation === session.generation ? last : undefined;
    const byThis = session.boundBy.kind === "standing_invite" && session.boundBy.id === this.state.id;
    if (join === undefined) {
      if (byThis) {
        throw new Error(
          `Position ${id}'s generation ${session.generation} was bound by invite ${this.state.id}, which recorded no join of it`,
        );
      }
      return undefined;
    }
    if (!byThis) {
      throw new Error(
        `Position ${id}'s generation ${session.generation} was joined by invite ${this.state.id} but bound by another credential`,
      );
    }
    return join;
  }

  // The seat the rules give, or none. A free position is taken only while
  // the invite's sessions hold fewer than `limit`; at the limit a join may
  // still take back a silent seat of its own.
  #choose(
    seats: readonly Seat[],
    harness: StandingJoinHarness | undefined,
    limit: number,
    available?: PositionId,
  ): Taken | undefined {
    const silent = seats.flatMap((seat) => (seat.kind === "ours" && !seat.present ? [seat] : []));
    if (harness !== undefined) {
      const own = silent
        .filter((seat) => sameHarness(seat.harness, harness))
        .reduce<Ours | undefined>(
          (best, seat) => (best === undefined || seat.lastHeardAt > best.lastHeardAt ? seat : best),
          undefined,
        );
      if (own !== undefined) return own;
    }
    const held = seats.filter((seat) => seat.kind === "ours" || seat.kind === "draining").length;
    if (available && held < limit) return { kind: "new", id: available };
    const free = seats.find((seat): seat is Free => seat.kind === "free");
    if (free !== undefined && held < limit) return free;
    return silent.reduce<Ours | undefined>(
      (oldest, seat) => (oldest === undefined || seat.lastHeardAt < oldest.lastHeardAt ? seat : oldest),
      undefined,
    );
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(
    event: StoredEvent<StandingInviteEvent>,
    lastJoins: Partial<Record<PositionId, StandingJoin>>,
  ): StandingInvite {
    const at = `in standing-invite/${event.stream.id} at stream version ${event.streamVersion}`;
    switch (event.type) {
      case "StandingInviteIssued":
        if (this.state.status !== "absent") {
          throw new Error(`StandingInviteIssued cannot follow an invite that is ${this.state.status}, ${at}`);
        }
        {
          const id = standingInviteId(event.stream.id);
          if (!id.ok)
            throw new Error(`StandingInviteIssued is in a stream whose id does not parse: ${id.error.code}, ${at}`);
          return new StandingInvite({ status: "issued", ...event.payload, id: id.value, lastJoins });
        }
      case "StandingInviteRedeemed": {
        if (this.state.status === "absent") {
          throw new Error(`StandingInviteRedeemed cannot follow an invite that is absent, ${at}`);
        }
        const { position, generation } = event.payload;
        // A group issue records no positions. Its stream alone cannot check
        // membership. Step 9 must check the position's origin against the
        // invite's group when deciding the join, before recording it.
        if (this.state.covers.kind !== "group" && !coveredPositions(this.state.covers).includes(position)) {
          throw new Error(`StandingInviteRedeemed takes position ${position}, which the invite does not cover, ${at}`);
        }
        if (this.state.revoked !== undefined || event.occurredAt >= this.state.expiresAt) {
          throw new Error(`StandingInviteRedeemed follows an invite that admits nobody new, ${at}`);
        }
        const earlier = Object.hasOwn(lastJoins, position) ? lastJoins[position] : undefined;
        if (earlier !== undefined && generation <= earlier.generation) {
          throw new Error(
            `StandingInviteRedeemed binds generation ${generation} of ${position}, not past its join of ${earlier.generation}, ${at}`,
          );
        }
        lastJoins[position] = { ...event.payload, at: event.occurredAt };
        return this;
      }
      case "StandingInviteRevoked":
        if (this.state.status === "absent") {
          throw new Error(`StandingInviteRevoked cannot follow an invite that is absent, ${at}`);
        }
        return new StandingInvite({ ...this.state, revoked: this.#revokedBy(event, at) });
      default:
        return unreachable(event);
    }
  }
}

type Free = { readonly kind: "free"; readonly id: PositionId; readonly position: Position };
type Ours = {
  readonly kind: "ours";
  readonly id: PositionId;
  readonly position: Position;
  readonly generation: number;
  /** When it was last heard from, its binding's instant until its first contact: what the rules compare. */
  readonly lastHeardAt: Instant;
  /** Its last contact, absent for a session never heard from: what a join that takes it records. */
  readonly heardAt?: Instant;
  readonly present: boolean;
  readonly harness?: StandingJoinHarness;
};
type Seat =
  | Free
  | Ours
  /** A position whose session joined by another credential, draining or not. */
  | { readonly kind: "held"; readonly id: PositionId; readonly position: Position }
  /** A draining position whose session joined by this invite's chain: it counts against the seats until its drain ends. */
  | {
      readonly kind: "draining";
      readonly id: PositionId;
      readonly position: Position;
      readonly generation: number;
      /** The last instant its drain may run, when its apply gave a limit. */
      readonly drainEndsBy?: Instant;
      readonly harness?: StandingJoinHarness;
    }
  | { readonly kind: "gone"; readonly id: PositionId; readonly position: Position };
type Taken = Free | Ours | { readonly kind: "new"; readonly id: PositionId };

/** What an issue covers, as its event records it, with the team and role it is of; or why the topology has none. */
function coveredBy(
  topology: Topology,
  asked: StandingInviteAsked,
): Result<
  { readonly covers: StandingInviteTarget; readonly team: TeamPath; readonly role: RoleName },
  { readonly code: "group_unknown" | "role_unknown" | "position_unknown" | "standing_invite_seats_out_of_range" }
> {
  const entries = appliedPositions(topology);
  switch (asked.kind) {
    case "group": {
      const group = currentGroup(topology, asked.group);
      if (group === undefined) return err({ code: "group_unknown" });
      const seats = asked.seats ?? 1;
      const direct = asked.direct ?? "not_allowed";
      if (!Number.isSafeInteger(seats) || seats < 1 || seats > group.up_to || (direct === "allowed" && seats > 1))
        return err({ code: "standing_invite_seats_out_of_range" });
      const { team, role, appliedIn } = group;
      return ok({ covers: { kind: "group", group: asked.group, role, appliedIn, seats, direct }, team, role });
    }
    case "position": {
      const found = entries.find((each) => each.key === asked.position);
      if (found === undefined) return err({ code: "position_unknown" });
      const direct = asked.direct ?? "not_allowed";
      return ok({ covers: { kind: "position", position: found.id, direct }, team: found.team, role: found.role });
    }
    case "role": {
      const { team, role } = asked;
      const positions = entries.filter((each) => each.team === team && each.role === role).map((each) => each.id);
      if (positions.length === 0) return err({ code: "role_unknown" });
      const seats = asked.seats ?? 1;
      const direct = asked.direct ?? "not_allowed";
      // An invite that may direct a team gives one session that standing at a time, whatever the role's size.
      if (
        !Number.isSafeInteger(seats) ||
        seats < 1 ||
        seats > positions.length ||
        (direct === "allowed" && seats > 1)
      ) {
        return err({ code: "standing_invite_seats_out_of_range" });
      }
      return ok({ covers: { kind: "role", team, role, positions, seats, direct }, team, role });
    }
    default:
      return unreachable(asked);
  }
}

/** The positions of the applied topology, in its order, with their keys, ids, teams and roles; none if it was never applied. */
function appliedPositions(topology: Topology): readonly {
  readonly key: PositionKey;
  readonly id: PositionId;
  readonly team: TeamPath;
  readonly role: RoleName;
}[] {
  switch (topology.state.status) {
    case "not_applied":
      return [];
    case "applied": {
      const { document, positions } = topology.state;
      return document.positions.map((each, index) => {
        const entry = positions[index];
        // The topology's fold checks the two lists name the same keys in the same order.
        if (entry === undefined || entry.key !== each.key) throw new Error(`No id recorded for position ${each.key}`);
        return { key: each.key, id: entry.id, team: each.team, role: each.role };
      });
    }
    default:
      return unreachable(topology.state);
  }
}

/** The positions an invite covers, in the order its issue recorded. */
export function coveredPositions(covers: StandingInviteTarget): readonly PositionId[] {
  if (covers.kind === "group") return [];
  return covers.kind === "position" ? [covers.position] : covers.positions;
}

/** The team and role an invite is for: its own for a role, the position's for one position. */
function coveredRole(
  covers: StandingInviteCovers,
  seats: readonly StandingSeat[],
): { readonly team: TeamPath; readonly role: RoleName } | undefined {
  if (covers.kind === "role") return covers;
  const state = seats[0]?.position.state;
  return state === undefined || state.status === "absent" ? undefined : state;
}

/** Whether the issuer gave their word that the invite may cover a role that directs, which a role cover carries only with one seat. */
function directAllowed(covers: StandingInviteTarget): boolean {
  return covers.direct === "allowed";
}

/**
 * The most positions the invite's chain may hold at once: its seats for a
 * role, one for a position. One position has nothing free once the chain
 * holds it, so the limit of one never decides a join; it is written out so
 * the rule reads the same for both covers.
 */
function seatLimit(covers: StandingInviteTarget): number {
  return covers.kind === "position" ? 1 : covers.seats;
}

/** Whether `role` in `team` holds a `direct` grant in the topology as applied. */
export function mayDirect(
  topology: Topology,
  held: { readonly team: TeamPath; readonly role: RoleName } | undefined,
): boolean {
  if (held === undefined || topology.state.status !== "applied") return false;
  return topology.state.grants.some(
    (grant) => grant.kind === "direct" && grant.holder.team === held.team && grant.holder.role === held.role,
  );
}

/** Whether a replacement covers the same places as the invite it replaces: the same position, or the same team and role. */
function samePlaces(old: StandingInviteTarget, asked: StandingInviteTarget): boolean {
  switch (old.kind) {
    case "group":
      return (
        asked.kind === "group" &&
        asked.group === old.group &&
        asked.role === old.role &&
        asked.appliedIn === old.appliedIn
      );
    case "position":
      return asked.kind === "position" && asked.position === old.position;
    case "role":
      return asked.kind === "role" && asked.team === old.team && asked.role === old.role;
    default:
      return unreachable(old);
  }
}

/** Whether two lists of ids are the same ids in the same order. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((each, index) => each === b[index]);
}

/** The key of a position a seat of the chain holds, which was created to be held. */
function positionKeyOf(position: Position): PositionKey {
  if (position.state.status === "absent") throw new Error("A seat of the chain is held at a position never created");
  return position.state.key;
}

/** Whether a join's harness is the one another join gave: the same id from the same variable. */
function sameHarness(a: StandingJoinHarness | undefined, b: StandingJoinHarness | undefined): boolean {
  return a !== undefined && b !== undefined && a.variable === b.variable && a.id === b.id;
}

/** The first whole minute at or after `at`, so a join tried in that minute finds the session silent. */
function wholeMinuteFrom(at: Instant): Instant {
  const minute = 60_000;
  const made = instant(Math.ceil(at / minute) * minute);
  if (!made.ok) throw new Error(`A whole minute does not parse: ${made.error.code}`);
  return made.value;
}

/** Reads a decided event back as a load will, so an event the model could not load is never appended. */
function readBack(body: unknown, decidedBy: string): void {
  const read = StandingInvite.events.safeParse(body);
  if (!read.success)
    throw new Error(`${decidedBy} decided an event its own schema refuses:\n${z.prettifyError(read.error)}`);
}

function minutes(count: number): Duration {
  const made = duration(count * 60_000);
  if (!made.ok) throw new Error(`A lifetime of ${count} minutes does not parse: ${made.error.code}`);
  return made.value;
}

function days(count: number): Duration {
  return minutes(count * 24 * 60);
}
