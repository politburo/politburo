import { z } from "zod";
import type { NewEvent } from "../event/event.ts";
import type { RecordedPerson } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import type { Result } from "../result/result.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { type Instant, storedInstant } from "../time/time.ts";
import {
  POSITION_COUNT_MAX,
  storedGroupKey,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import type { GroupKey, RoleName, TeamPath, TopologyName } from "../topology-document/topology-names.ts";
import { upcastStandingInviteIssuedV1 } from "./standing-invite-upcasters.ts";

// The events of a standing invite, in the stream kind `standing-invite` whose
// id is the invite's id (#483, docs/design/standing-invites.md, "Events and
// who asserts them"). The model, `StandingInvite` (#489), decides them,
// takes `events` from `standingInviteEvents` and its fold from the union
// below; its routes, and `report_in` for a join, run them (#490).

/**
 * What an invite admits to: one position, or any of a role's positions in a
 * team up to a number held at once, its seats (the owners' ruling of 28 Dec
 * 2026 on PR #495). Each variant carries only what exists in it: an invite to
 * one position has no list beside it to disagree with.
 */
export type StandingInviteCovers =
  | {
      readonly kind: "position";
      readonly position: PositionId;
      /** Whether the owner allowed a role that may direct, judged again at each join: `not_allowed` refuses a join once the role may direct. */
      readonly direct: "allowed" | "not_allowed";
    }
  | {
      readonly kind: "role";
      readonly team: TeamPath;
      readonly role: RoleName;
      /** Every position of the role in the team at issue, in the order of their keys: the ones a join may take. */
      readonly positions: readonly PositionId[];
      /** How many of them the invite's chain may hold at once: 1 to the number of `positions`, and 1 where `direct` is `allowed`. */
      readonly seats: number;
      /** As for one position: an invite to a role that may direct holds one seat at most. */
      readonly direct: "allowed" | "not_allowed";
    };

export type StandingInviteIssuedPayload = {
  readonly topology: TopologyName;
  readonly covers: StandingInviteCovers;
  /** The first instant at which the invite admits nobody new. */
  readonly expiresAt: Instant;
  readonly issuedBy: RecordedPerson;
  /**
   * The invite this one replaces, then the one that one replaced, and so on
   * to the start of the chain: empty for an invite that replaces none. Kept
   * whole so a join declares every stream of the chain before it loads
   * anything.
   */
  readonly replaces: readonly StandingInviteId[];
};

/** Asserted by the person who issued the invite: issuing is their act, which the control plane records. */
export type StandingInviteIssued = NewEvent<"StandingInviteIssued", 1, StandingInviteIssuedPayload>;

/** A group is identified by its key and the version that added it, even if the key is later reused. */
export type StandingInviteTarget =
  | StandingInviteCovers
  | {
      readonly kind: "group";
      readonly group: GroupKey;
      readonly role: RoleName;
      readonly appliedIn: number;
      readonly seats: number;
      readonly direct: "allowed" | "not_allowed";
    };
export type StandingInviteIssuedV2Payload = Omit<StandingInviteIssuedPayload, "covers"> & {
  readonly covers: StandingInviteTarget;
};
type StandingInviteIssuedV2 = NewEvent<"StandingInviteIssued", 2, StandingInviteIssuedV2Payload>;

/** The longest harness id kept, in characters. The ids known are UUIDs and shorter. */
export const HARNESS_ID_MAX_LENGTH = 128;

/** The longest name of the variable a harness id came from, in characters. */
export const HARNESS_VARIABLE_MAX_LENGTH = 64;

/**
 * The harness id a join gave and the name of the variable it came from. It is
 * not a secret and proves nothing. Both are opaque to the event: which
 * variables a join reads is the CLI's list, which may change, while a
 * redemption once stored is read for good, so the schema checks only their
 * syntax and never a list of names.
 */
export type StandingJoinHarness = { readonly variable: string; readonly id: string };

/**
 * The session a join took a seat back from: its generation, the bound one's
 * less one, and when the control plane last heard from it, absent for a
 * session never heard from, which a join counts as heard from at its binding.
 */
export type StandingJoinReplaced = { readonly generation: number; readonly lastHeardAt?: Instant };

export type StandingInviteRedeemedPayload = {
  /** The position the join took, which the policy that follows binds. */
  readonly position: PositionId;
  /** The generation of the session bound, the position's next. */
  readonly generation: number;
  /** Absent for a join that gave no harness id. */
  readonly harness?: StandingJoinHarness;
  /**
   * Absent for a join that took a free seat. For one that took a seat back
   * from a silent session, the presence the decision found, since it comes
   * from `last_heard`, which replay never reads.
   */
  readonly replaced?: StandingJoinReplaced;
};

/** Asserted by the control plane: accepting the invite and choosing the position are its own decisions. Its time is the invite's last use. */
export type StandingInviteRedeemed = NewEvent<"StandingInviteRedeemed", 1, StandingInviteRedeemedPayload>;

export type StandingInviteRevokedPayload = {
  readonly revokedBy: RecordedPerson;
  /** The invite whose issue revoked this one. Absent for a revoke an owner asked for. */
  readonly replacedBy?: StandingInviteId;
};

/**
 * Asserted by the person who revoked the invite, or, for a replacement, the
 * person who issued the new one. It stops new joins only: the sessions that
 * joined by the invite stay.
 */
export type StandingInviteRevoked = NewEvent<"StandingInviteRevoked", 1, StandingInviteRevokedPayload>;

export type StandingInviteEvent =
  | StandingInviteIssued
  | StandingInviteIssuedV2
  | StandingInviteRedeemed
  | StandingInviteRevoked;

function storedThrough<T>(make: (input: string) => Result<T, { readonly code: string }>): z.ZodType<T, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

const storedPositionId = storedThrough(positionId);
const storedStandingInviteId = storedThrough(standingInviteId);
const storedPerson: z.ZodType<RecordedPerson> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("person"), id: z.string().min(1) }),
]);

// Visible ASCII, no space: a harness's id is a UUID or a token like one, and
// it is shown to owners in their list of positions.
const HARNESS_ID_SYNTAX = /^[!-~]+$/;

// A name a shell can set: a letter or an underscore, then letters, digits and underscores.
const HARNESS_VARIABLE_SYNTAX = /^[A-Za-z_][A-Za-z0-9_]*$/;

const storedHarnessId = z.string().min(1).max(HARNESS_ID_MAX_LENGTH).regex(HARNESS_ID_SYNTAX);

/**
 * Whether `report_in` takes this text as a harness id: the one test of it, so
 * a client that refuses an id before it calls draws the line where the
 * server does (issue #521).
 */
export function isHarnessId(text: string): boolean {
  return storedHarnessId.safeParse(text).success;
}

/** A harness id and its variable's name, as an event keeps them and `report_in` takes them. */
export const storedStandingJoinHarness: z.ZodType<StandingJoinHarness> = z.strictObject({
  variable: z.string().min(1).max(HARNESS_VARIABLE_MAX_LENGTH).regex(HARNESS_VARIABLE_SYNTAX),
  id: storedHarnessId,
});

const numbered = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("position"),
    position: storedPositionId,
    direct: z.enum(["allowed", "not_allowed"]),
  }),
  z
    .strictObject({
      kind: z.literal("role"),
      team: storedTeamPath,
      role: storedRoleName,
      positions: z
        .array(storedPositionId)
        .min(1)
        .refine((positions) => new Set(positions).size === positions.length, "a position named twice"),
      seats: z.int().min(1),
      direct: z.enum(["allowed", "not_allowed"]),
    })
    .refine((covers) => covers.seats <= covers.positions.length, "more seats than positions")
    .refine(
      (covers) => covers.direct === "not_allowed" || covers.seats === 1,
      "a role that may direct given more than one seat",
    ),
]);

// Only the issue decision knows the ceiling at issue. A later apply can lower it.
const group = z
  .strictObject({
    kind: z.literal("group"),
    group: storedGroupKey,
    role: storedRoleName,
    appliedIn: z.int().min(1),
    seats: z.int().min(1).max(POSITION_COUNT_MAX),
    direct: z.enum(["allowed", "not_allowed"]),
  })
  .refine(
    (covers) => covers.direct === "not_allowed" || covers.seats === 1,
    "a group that may direct given more than one seat",
  );

export const storedStandingInviteCovers: z.ZodType<StandingInviteTarget> = z.discriminatedUnion("kind", [
  ...numbered.options,
  group,
]);
const issued = z.strictObject({
  topology: storedTopologyName,
  covers: numbered,
  expiresAt: storedInstant,
  issuedBy: storedPerson,
  replaces: z
    .array(storedStandingInviteId)
    .refine((replaces) => new Set(replaces).size === replaces.length, "an invite named twice in its chain"),
});

/** Every version of every standing invite event, as a load reads it. */
export const standingInviteEvents: z.ZodType<EventBody<StandingInviteEvent>> = z.discriminatedUnion("type", [
  z.discriminatedUnion("v", [
    z
      .strictObject({ type: z.literal("StandingInviteIssued"), v: z.literal(1), payload: issued })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastStandingInviteIssuedV1(body.payload) })),
    z.strictObject({
      type: z.literal("StandingInviteIssued"),
      v: z.literal(2),
      payload: issued.extend({ covers: storedStandingInviteCovers }),
    }),
  ]),
  z.strictObject({
    type: z.literal("StandingInviteRedeemed"),
    v: z.literal(1),
    payload: z
      .strictObject({
        position: storedPositionId,
        generation: z.int().min(1),
        harness: storedStandingJoinHarness.exactOptional(),
        replaced: z
          .strictObject({ generation: z.int().min(1), lastHeardAt: storedInstant.exactOptional() })
          .exactOptional(),
      })
      .refine(
        (payload) => payload.replaced === undefined || payload.replaced.generation === payload.generation - 1,
        "a replaced session other than the one before the one bound",
      ),
  }),
  z.strictObject({
    type: z.literal("StandingInviteRevoked"),
    v: z.literal(1),
    payload: z.strictObject({ revokedBy: storedPerson, replacedBy: storedStandingInviteId.exactOptional() }),
  }),
]);
