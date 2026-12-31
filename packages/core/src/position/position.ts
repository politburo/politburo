import { z } from "zod";
import type { ReturnReason } from "../delivery/delivery.ts";
import { type EnrolmentCodeId, enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import type { Unread } from "../inbox/inbox.ts";
import { type LastHeard, listeningOf, presenceEnds, presenceOf } from "../last-heard/last-heard.ts";
import type { EventBody } from "../model/model.ts";
import type { PositionId } from "../position-id/position-id.ts";
import {
  type ProviderCode,
  type ProviderSessionId,
  providerCode,
  providerSessionId,
  WAKE_ANSWER_WAIT,
  type WakeAnswer,
  type WakeMethod,
  type WakeRequestId,
  type WakeTarget,
  wakeMethod,
  wakeRequestId,
} from "../providers/providers.ts";
import { err, ok, type Result } from "../result/result.ts";
import { type RoleInviteId, roleInviteId } from "../role-invite-id/role-invite-id.ts";
import { type SessionLink, sessionLink } from "../session-link/session-link.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { addDuration, type Duration, duration, type Instant, storedDuration, storedInstant } from "../time/time.ts";
import {
  storedGroupKey,
  storedPositionKey,
  storedPositionName,
  storedRoleName,
  storedTeamPath,
  storedTopologyName,
} from "../topology-document/topology-document.ts";
import {
  type GroupKey,
  groupPositionKey,
  type PositionKey,
  type PositionName,
  type RoleName,
  type TeamPath,
  type TopologyName,
} from "../topology-document/topology-names.ts";
import { attendanceOf, lapseStands, TELL_AFTER, UNREAD_GAP } from "../unattended/unattended.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  type EarlierRetirement,
  type PositionCreatedV1Payload,
  type PositionRetiredV1,
  type PositionRetiredV1Payload,
  upcastPositionCreatedV1,
  upcastPositionDrainAppliedV1,
  upcastPositionRetiredV1,
  upcastSessionBoundV1,
  upcastSessionBoundV2,
  upcastSessionBoundV3,
} from "./position-upcasters.ts";

// A seat in a topology, in a stream of its own whose id is the position's id.
// The apply that first names its key opens the stream, through a policy, and
// the event repeats what the position needs from that apply, so the position
// never reads the topology's stream. A session comes to hold the position by
// redeeming an enrolment code or a role invite, which binds it, through a
// policy, with the next generation number. A later binding replaces it, and the session
// token of an earlier generation stops working.

/** The invite whose redemption opened a group's position: a role invite or a standing invite. */
export type JoinCredential =
  | { readonly kind: "role_invite"; readonly id: RoleInviteId }
  | { readonly kind: "standing_invite"; readonly id: StandingInviteId };

/**
 * What opened a position: an apply, for a numbered position, or a join to a
 * group, with the group, the name drawn at the join and the invite redeemed.
 * The position's key is the group's, a dot and that name.
 */
export type PositionOrigin =
  | { readonly kind: "apply" }
  | {
      readonly kind: "join";
      readonly group: GroupKey;
      readonly name: PositionName;
      readonly credential: JoinCredential;
    };

export type PositionCreatedPayload = PositionCreatedV1Payload & {
  readonly origin: PositionOrigin;
};

/**
 * Asserted by the control plane: creating a position is its own decision about
 * its own records. The reader shipped first (#578). Step 7a writes version 2
 * for both origins and still upcasts version 1 as a numbered position.
 */
export type PositionCreated = NewEvent<"PositionCreated", 2, PositionCreatedPayload>;

/** What a session was bound by: the enrolment code, the role invite or the standing invite whose redemption bound it. */
export type SessionSource =
  | { readonly kind: "enrolment_code"; readonly id: EnrolmentCodeId }
  | { readonly kind: "role_invite"; readonly id: RoleInviteId }
  | { readonly kind: "standing_invite"; readonly id: StandingInviteId };

export type SessionBoundPayload = {
  /** 1 for the position's first session, then one more for each binding: it tells a current session token from an earlier one. */
  readonly generation: number;
  /**
   * The redemption that bound the session. Every binding recorded before
   * version 3 was an enrolment code's, and none before version 4 was a
   * standing invite's.
   */
  readonly boundBy: SessionSource;
  /**
   * The version of the charter report-in gave the session: the version of the
   * topology it was built from. Every binding version 2, 3 or 4 records has it;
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
export type SessionBound = NewEvent<"SessionBound", 4, SessionBoundPayload>;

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

export type CharterHandedOverPayload = {
  /** The generation of the session the charter was given to: the one bound when it was given. */
  readonly generation: number;
  /** The version of the charter given: the version of the topology the position was at. */
  readonly charterVersion: number;
};

/**
 * Asserted by the control plane: it gave the bound session its charter, at
 * the version of the topology the position is at, in an answer. It is a
 * handover, and claims nothing about whether the session read it. A
 * binding's report-in is the first handover, through the version
 * `SessionBound` records; this records each one after it.
 */
export type CharterHandedOver = NewEvent<"CharterHandedOver", 1, CharterHandedOverPayload>;

type SessionEnd = "hand_over" | "owner" | "replaced";

export type PositionRetiredPayload = {
  /** The removing apply's version, or the position's own version when its session ends outside a drain. */
  readonly topologyVersion: number;
  readonly ended:
    | { readonly by: "apply" }
    | { readonly by: "drain_end" }
    | { readonly by: SessionEnd; readonly generation: number };
};

/**
 * Retirement ends the position and unbinds any last session. The person
 * ending a drain asserts the retirement. The control plane asserts one
 * from a removal without a session, a hand-over or a drain expiry.
 * A group's session asserts its own departure directly, without a drain.
 */
export type PositionRetired = PositionRetiredV1 | NewEvent<"PositionRetired", 2, PositionRetiredPayload>;

export type PositionDrainAppliedPayload = {
  /** The version of the position's topology whose apply no longer holds its key, later than the one the position is at. */
  readonly topologyVersion: number;
  /** The generation of the session bound when the drain began: the one whose token is narrowed. */
  readonly generation: number;
  /**
   * The last instant the drain may run: the apply's time plus the limit it
   * gave, computed once so replay never computes it again. Absent when the
   * apply gave no limit, and from a version 1 drain, which could hold none.
   */
  readonly drainEndsBy?: Instant;
};

/**
 * Asserted by the control plane: an apply of the position's topology no
 * longer holds the position's key while a session is bound to it, so the
 * position drains instead of retiring. It is a decision about the control
 * plane's own records, and claims nothing about the session: whether it
 * heard, handed over or stopped. The position keeps the version it last held,
 * at which a draining position is judged. When the drain began is the
 * event's `recordedAt`, and its supervisors come from the grants of that last
 * version, so neither is repeated here.
 */
export type PositionDrainApplied = NewEvent<"PositionDrainApplied", 2, PositionDrainAppliedPayload>;
export type PositionHandOverDeclaredPayload = {
  /** The generation of the draining session that declares it has handed over: the one the drain was recorded for. */
  readonly generation: number;
};

/**
 * Asserted by the position: its draining session declares it has handed over.
 * It is the session's report, and claims nothing the control plane witnessed:
 * not that its work was finished, told or put down, nor anything about its
 * mail. The retirement that ends the drain follows it in the same decision.
 */
export type PositionHandOverDeclared = NewEvent<"PositionHandOverDeclared", 1, PositionHandOverDeclaredPayload>;
export type PositionDrainExpiredPayload = {
  /** The generation of the draining session whose time ran out: the one the drain was recorded for. */
  readonly generation: number;
};

/**
 * Asserted by the control plane: the drain's time, the `drainEndsBy` its apply
 * gave, ran out with no hand-over declared and no command ending the drain (25 Dec 2026,
 * #297). It claims only that the time passed and what the control plane did
 * about it, not whether the session heard, handed over or stopped. The
 * retirement that ends the drain follows it in the same decision, asserted by
 * the control plane too, so without this event the log could not tell an
 * expiry from an apply's retirement.
 */
export type PositionDrainExpired = NewEvent<"PositionDrainExpired", 1, PositionDrainExpiredPayload>;

export type PositionAskLapsedPayload = {
  /** The generation of the binding whose asks lapsed: the one bound when the event was recorded. */
  readonly generation: number;
  /**
   * That binding's ask kept, `last_heard`'s `asked_at`, as `listeningOf` reads
   * it; absent when it never asked for mail, as a session that reported in and
   * armed no listener never does. A later ask that moves the ask kept past it
   * is the position back.
   */
  readonly askedAt?: Instant;
  /**
   * Whether the session was present, by any contact, when the event was
   * recorded: a session at work whose listener is not armed. Not present, it
   * has gone, or is open and waiting for its person. A reading of contacts,
   * not a claim about the session's process.
   */
  readonly present: boolean;
  /** How many deliveries waited unread by that binding. */
  readonly unread: number;
  /** When the oldest of them was created. */
  readonly unreadSince: Instant;
  /**
   * The first instant the mail was unattended for this binding: as
   * `attendanceOf` gave it, the later of the mail passing its gap and the
   * binding's listener window ending after its ask kept, or the binding, when
   * that is later: an earlier session may have attended the mail until then.
   * The wait before telling ran from it. Recorded so no reader works it out
   * again from the windows of the code it runs.
   */
  readonly unattendedSince: Instant;
  /** The gap unread mail waited before it could be unattended, {@link UNREAD_GAP} when the event was decided. */
  readonly gap: Duration;
  /** How long it stayed unattended before the event, {@link TELL_AFTER} when the event was decided. */
  readonly tellAfter: Duration;
};

/**
 * Asserted by the control plane: the position's asks for mail lapsed while
 * unread mail waited (#14, step 2). Its mail was unattended, as `attendanceOf`
 * judges it for the owner's list, for {@link TELL_AFTER}: unread past the gap,
 * with no listener of its binding asking. It claims only what the control
 * plane saw, the asks stopping with mail waiting, never why, nor whether the
 * session stopped or waits for its person. A binding is recorded once until
 * it asks again: the position is back once its session asks after the event,
 * moving the ask kept past `askedAt`, or a new session is bound. It records a
 * fact about mail, never about work: no body, reference or outcome.
 */
export type PositionAskLapsed = NewEvent<"PositionAskLapsed", 1, PositionAskLapsedPayload>;

export type WakeRequestedPayload = {
  /** The request's own id, which its answer names. */
  readonly request: WakeRequestId;
  /** The generation of the binding whose asks lapsed. */
  readonly generation: number;
  /** The ask kept that the lapse recorded, absent where it recorded none: with `generation`, which lapse this is for. */
  readonly askedAt?: Instant;
  /** The method asked for, the first the host offered. */
  readonly method: WakeMethod;
};

/**
 * Asserted by the control plane: it asked a provider, through the host's
 * `Providers`, to wake the position whose asks lapsed with no session present
 * (#14, step 3). It is recorded before the provider is called, so a call cut
 * off after it is one that may have been made, and is never made again. It
 * claims only that the request was made, never that a session started. One
 * lapse gives at most one. It records a fact about topology, never about
 * work. Its time, like its answer's and its expiry's, is the instant the
 * alarm's run began, which the core is given, not the instant of the call:
 * an answer occurs at its request's time however long the provider took.
 */
export type WakeRequested = NewEvent<"WakeRequested", 1, WakeRequestedPayload>;

export type WakeAcceptedPayload = {
  readonly request: WakeRequestId;
  /** The provider's id for the session it started, where it gave one. */
  readonly session?: ProviderSessionId;
  /** That session's web address, where the provider gave one. */
  readonly link?: SessionLink;
};

/**
 * Asserted by the provider, the method named: it took a wake request. It
 * claims only the provider's answer, never that a session started or reported
 * in: a session that does reports in as any other. Its time is its run's, as
 * {@link WakeRequested} says.
 */
export type WakeAccepted = NewEvent<"WakeAccepted", 1, WakeAcceptedPayload>;

/** Whether a wake is to be asked for a position now, as `Position.wakeJudgement` reads it. */
export type WakeJudgement =
  | { readonly kind: "ask"; readonly target: WakeTarget }
  | { readonly kind: "wait"; readonly target: WakeTarget; readonly until: Instant }
  | { readonly kind: "none" };

/**
 * Why a wake request was refused: the method does not apply to the position,
 * or the provider refused it with a code of its own. The two are apart, so a
 * provider's code that reads `not_applicable` is still the provider's code.
 */
export type WakeRejectedReason =
  | { readonly kind: "not_applicable" }
  | { readonly kind: "refused"; readonly code: ProviderCode };

export type WakeRejectedPayload = {
  readonly request: WakeRequestId;
  readonly reason: WakeRejectedReason;
};

/**
 * A wake request was refused, for `reason`. It is asserted by whoever judged
 * it: the provider its method names where the provider was asked, and the
 * control plane where the host's adapter judged that the method does not
 * apply without asking the provider.
 */
export type WakeRejected = NewEvent<"WakeRejected", 1, WakeRejectedPayload>;

export type WakeExpiredPayload = {
  readonly request: WakeRequestId;
  /**
   * How long the request went unanswered: {@link WAKE_ANSWER_WAIT} or more, as
   * the alarm ran it, counted between the starts of the two runs, so it may
   * hold time the first run spent before the call.
   */
  readonly waited: Duration;
};

/**
 * Asserted by the control plane: a wake request had no answer after
 * {@link WAKE_ANSWER_WAIT}. The call may have been made, so it is not tried
 * again. No answer follows it: the core waits for the provider's answer only
 * within the run that asked, so one that comes later is not kept.
 */
export type WakeExpired = NewEvent<"WakeExpired", 1, WakeExpiredPayload>;

type DecidedEvent =
  | PositionCreated
  | SessionBound
  | PositionVersionApplied
  | CharterHandedOver
  | PositionRetired
  | PositionDrainApplied
  | PositionHandOverDeclared
  | PositionDrainExpired
  | PositionAskLapsed
  | WakeRequested
  | WakeAccepted
  | WakeRejected
  | WakeExpired;

/** A reader can also see the upcast marker. A decision must never write it. */
export type PositionEvent = DecidedEvent | NewEvent<"PositionRetired", 2, EarlierRetirement>;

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

// An id or link a wake event records, read back through the constructor that checked it.
function storedThrough<T>(make: (input: string) => Result<T, { readonly code: string }>): z.ZodType<T, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
}

const storedWakeRequestId = storedThrough(wakeRequestId);
const storedWakeMethod = storedThrough(wakeMethod);
const storedProviderSessionId = storedThrough(providerSessionId);
const storedProviderCode = storedThrough(providerCode);
const storedSessionLink = storedThrough(sessionLink);
const storedStandingInviteId = storedThrough(standingInviteId);

// What version 3 could record: no standing invite yet.
const storedSessionSourceV3 = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("enrolment_code"), id: storedEnrolmentCodeId }),
  z.strictObject({ kind: z.literal("role_invite"), id: storedRoleInviteId }),
]);

const storedSessionSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("enrolment_code"), id: storedEnrolmentCodeId }),
  z.strictObject({ kind: z.literal("role_invite"), id: storedRoleInviteId }),
  z.strictObject({ kind: z.literal("standing_invite"), id: storedStandingInviteId }),
]);

const positionCreatedFields = z.strictObject({
  topology: storedTopologyName,
  topologyVersion: z.int().min(1),
  key: storedPositionKey,
  team: storedTeamPath,
  role: storedRoleName,
});

// Only a join makes a key whose last part holds a dot, a group's entry name
// and the name drawn, since no name in the id syntax holds one; so an apply's
// key with a dot was never written, at either version.
function isGroupsKey(key: string): boolean {
  return key.slice(key.lastIndexOf("/") + 1).includes(".");
}

const positionCreatedV1 = positionCreatedFields.refine(
  (payload) => !isGroupsKey(payload.key),
  "an apply's key holds no group's name",
);

const storedPositionOrigin = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply") }),
  z.strictObject({
    kind: z.literal("join"),
    group: storedGroupKey,
    name: storedPositionName,
    credential: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("role_invite"), id: storedRoleInviteId }),
      z.strictObject({ kind: z.literal("standing_invite"), id: storedStandingInviteId }),
    ]),
  }),
]);

// A join's position is keyed by its group and the name drawn, and sits in the
// group's team, so a key or team that says otherwise was never written.
const positionCreatedV2 = positionCreatedFields
  .extend({ origin: storedPositionOrigin })
  .refine(
    (payload) =>
      payload.origin.kind === "apply"
        ? !isGroupsKey(payload.key)
        : payload.key === groupPositionKey(payload.origin.group, payload.origin.name) &&
          payload.origin.group.slice(0, payload.origin.group.lastIndexOf("/")) === payload.team,
    "an apply's key holds no group's name, and a join's is its group's and its drawn name, in the group's team",
  );

const positionEvents = z.discriminatedUnion("type", [
  // Each released version of PositionCreated is read, and version 1 is upcast,
  // so the fold and every reader see version 2 alone.
  z.discriminatedUnion("v", [
    z
      .strictObject({ type: z.literal("PositionCreated"), v: z.literal(1), payload: positionCreatedV1 })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastPositionCreatedV1(body.payload) })),
    z.strictObject({ type: z.literal("PositionCreated"), v: z.literal(2), payload: positionCreatedV2 }),
  ]),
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
        v: 4 as const,
        payload: upcastSessionBoundV3(upcastSessionBoundV2(upcastSessionBoundV1(body.payload))),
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
      .transform((body) => ({
        type: body.type,
        v: 4 as const,
        payload: upcastSessionBoundV3(upcastSessionBoundV2(body.payload)),
      })),
    z
      .strictObject({
        type: z.literal("SessionBound"),
        v: z.literal(3),
        payload: z.strictObject({
          generation: z.int().min(1),
          boundBy: storedSessionSourceV3,
          charterVersion: z.int().min(1),
        }),
      })
      .transform((body) => ({ type: body.type, v: 4 as const, payload: upcastSessionBoundV3(body.payload) })),
    z.strictObject({
      type: z.literal("SessionBound"),
      v: z.literal(4),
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
  z.strictObject({
    type: z.literal("CharterHandedOver"),
    v: z.literal(1),
    payload: z.strictObject({ generation: z.int().min(1), charterVersion: z.int().min(1) }),
  }),
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("PositionRetired"),
        v: z.literal(1),
        payload: z.strictObject({ topologyVersion: z.int().min(1) }),
      })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastPositionRetiredV1(body.payload) })),
    z.strictObject({
      type: z.literal("PositionRetired"),
      v: z.literal(2),
      payload: z.strictObject({
        topologyVersion: z.int().min(1),
        ended: z.discriminatedUnion("by", [
          z.strictObject({ by: z.literal("apply") }),
          z.strictObject({ by: z.literal("drain_end") }),
          z.strictObject({ by: z.enum(["hand_over", "owner", "replaced"]), generation: z.int().min(1) }),
        ]),
      }),
    }),
  ]),
  // Each released version of PositionDrainApplied is read, and version 1 is
  // upcast, so the fold and every reader see version 2 alone.
  z.discriminatedUnion("v", [
    z
      .strictObject({
        type: z.literal("PositionDrainApplied"),
        v: z.literal(1),
        payload: z.strictObject({ topologyVersion: z.int().min(1), generation: z.int().min(1) }),
      })
      .transform((body) => ({ type: body.type, v: 2 as const, payload: upcastPositionDrainAppliedV1(body.payload) })),
    z.strictObject({
      type: z.literal("PositionDrainApplied"),
      v: z.literal(2),
      payload: z.strictObject({
        topologyVersion: z.int().min(1),
        generation: z.int().min(1),
        drainEndsBy: storedInstant.exactOptional(),
      }),
    }),
  ]),
  z.strictObject({
    type: z.literal("PositionHandOverDeclared"),
    v: z.literal(1),
    payload: z.strictObject({ generation: z.int().min(1) }),
  }),
  z.strictObject({
    type: z.literal("PositionDrainExpired"),
    v: z.literal(1),
    payload: z.strictObject({ generation: z.int().min(1) }),
  }),
  z.strictObject({
    type: z.literal("PositionAskLapsed"),
    v: z.literal(1),
    payload: z.strictObject({
      generation: z.int().min(1),
      askedAt: storedInstant.exactOptional(),
      present: z.boolean(),
      unread: z.int().min(1),
      unreadSince: storedInstant,
      unattendedSince: storedInstant,
      gap: storedDuration,
      tellAfter: storedDuration,
    }),
  }),
  z.strictObject({
    type: z.literal("WakeRequested"),
    v: z.literal(1),
    payload: z.strictObject({
      request: storedWakeRequestId,
      generation: z.int().min(1),
      askedAt: storedInstant.exactOptional(),
      method: storedWakeMethod,
    }),
  }),
  z.strictObject({
    type: z.literal("WakeAccepted"),
    v: z.literal(1),
    payload: z.strictObject({
      request: storedWakeRequestId,
      session: storedProviderSessionId.exactOptional(),
      link: storedSessionLink.exactOptional(),
    }),
  }),
  z.strictObject({
    type: z.literal("WakeRejected"),
    v: z.literal(1),
    payload: z.strictObject({
      request: storedWakeRequestId,
      reason: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("not_applicable") }),
        z.strictObject({ kind: z.literal("refused"), code: storedProviderCode }),
      ]),
    }),
  }),
  z.strictObject({
    type: z.literal("WakeExpired"),
    v: z.literal(1),
    payload: z.strictObject({ request: storedWakeRequestId, waited: storedDuration }),
  }),
]);

// A retry of a replaced generation gets the charter at its own binding.
// Link back one place per binding so folding a long history stays linear.
type BindingPlace = { readonly sequence: number; readonly previous?: BindingPlace };

/**
 * A bound session as the position holds it: what its binding recorded, when
 * the binding was recorded (its event's `occurredAt`), the
 * version of the charter last handed over to it after that, once one is, and,
 * once its asks lapsed, the ask kept the last {@link PositionAskLapsed} of its
 * generation recorded, absent within it when it had never asked.
 */
export type BoundSession = SessionBoundPayload & {
  readonly boundAt: Instant;
  readonly bindingPlace: BindingPlace;
  readonly charterHandedOver?: number;
  readonly handoverSequence?: number;
  readonly askLapsed?: { readonly askedAt?: Instant; readonly present: boolean };
};

/**
 * The last wake asked for the position, as its {@link WakeRequested}
 * recorded it, with when it was recorded and what became of it: the
 * provider's answer, once one is recorded, and when it was recorded as
 * expired, once it was. It outlives the binding it was for, and the
 * position's retirement, which the run that asked may record before the
 * answer it is waiting for.
 */
export type WakeHeld = WakeRequestedPayload & {
  readonly requestedAt: Instant;
  readonly answer?: WakeAnswered;
  readonly expiredAt?: Instant;
};

/** A provider's answer to a wake request, as the position holds it. */
export type WakeAnswered =
  | {
      readonly kind: "accepted";
      readonly at: Instant;
      readonly session?: ProviderSessionId;
      readonly link?: SessionLink;
    }
  | { readonly kind: "rejected"; readonly at: Instant; readonly reason: WakeRejectedPayload["reason"] };

/** Only a position a session has held has asked for a wake: see {@link WakeHeld}. */
type Woken = { readonly wake?: WakeHeld };

/**
 * Each status carries only what exists in it: a position not created has no
 * key, and one with no session bound has no generation. A bound position
 * holds one session, the latest bound; the state has room for no other. A
 * retired position keeps what it was, its topology version the last it held,
 * and the version it retired in. A group's position can retire at its own
 * version when its session ends, keeping the generation and cause. The
 * other two ways to retire are by an `apply`, which
 * retires only a position with no session, or at a `drain_end`, which keeps
 * the last session's generation as well, so that session can be told its
 * position is retired, and how the drain ended, `drainEndedBy`, which a
 * return of its uncollected mail gives as its reason. A draining position
 * keeps all a bound one holds, its session included, at the version it last held, with the version whose
 * apply began the drain beside it, its limit when its apply gave one, and,
 * once its session has declared its hand-over or its limit has run out, that
 * it has: the retirement follows in the same command, so a position is seen
 * declared or expired only while a stream is folded.
 */
export type PositionState =
  | { readonly status: "absent" }
  | ({ readonly status: "created" } & PositionCreatedPayload)
  | ({ readonly status: "bound" } & PositionCreatedPayload & Woken & { readonly session: BoundSession })
  | ({ readonly status: "draining" } & PositionCreatedPayload &
      Woken & {
        readonly session: BoundSession;
        readonly drainAppliedIn: number;
        /** The last instant the drain may run, when its apply gave a limit. */
        readonly drainEndsBy?: Instant;
        readonly handOverDeclared?: true;
        /** Its time ran out: the retirement follows in the same command, as it does a hand-over. */
        readonly drainExpired?: true;
      })
  | ({ readonly status: "retired" } & PositionCreatedPayload & Woken & PositionRetirement);

/** How a retired position was retired: see {@link PositionState}. */
export type PositionRetirement =
  | {
      readonly retiredBy: "session_end";
      readonly retiredIn: number;
      readonly lastGeneration: number;
      readonly sessionEndedBy: SessionEnd;
    }
  | { readonly retiredBy: "apply"; readonly retiredIn: number }
  | {
      readonly retiredBy: "drain_end";
      readonly retiredIn: number;
      readonly lastGeneration: number;
      /** The draining session declared its hand-over, an owner or admin ended the drain, or its time ran out. */
      readonly drainEndedBy: DrainEndedBy;
    };

/** How a drain ended: see {@link PositionRetirement}. */
export type DrainEndedBy = "hand_over" | "owner" | "expired";

export type PositionError =
  /** The position's stream is already open. Only a policy creates positions, so this is a bug where it is seen. */
  | { readonly code: "position_already_created" }
  /**
   * The position was never created. This refusal is a bug wherever it is
   * seen, and no route answers it (the enrolment code's own
   * `position_unknown`, for a code asked for a position never created or of
   * another topology, is a different refusal): only a policy binds sessions,
   * for an enrolment code or a role invite issued for created positions; only
   * a re-apply's policy carries a position to a new version, and only one it
   * kept; only a re-apply's policy retires a position, and only one the
   * version before held; and a charter is handed over only to a session whose
   * token checked, which names a position created and bound.
   */
  | { readonly code: "position_unknown" }
  /**
   * The version named is not later than the one the position is at. An apply
   * only moves a position forward, and only a policy carries a position to a
   * version or retires it in one, so this is a bug where it is seen.
   */
  | { readonly code: "position_version_not_later" }
  /**
   * The session the charter is asked for is not the one bound: an earlier
   * generation, one never bound, or any while no session is bound. A caller
   * whose token checked can meet this, since a binding can come between the
   * check and the handover.
   */
  | { readonly code: "charter_session_not_current" }
  /**
   * The position is retired: an apply no longer holds its key, and nothing
   * is decided for it again. A key that comes back is a new position. Only a
   * re-apply's policy retires a position, and only a policy binds, carries or
   * retires one. A binding never meets it: an enrolment code issued before the
   * retirement and redeemed after it is refused by the code itself as
   * `enrolment_code_position_retired`, and a role invite takes only a position
   * that is not retired, so a binding policy that meets it is a bug, which
   * faults the report-in. A route that meets a retired position answers with
   * its own code. A charter's handover,
   * which a session's own fetch asks for, returns it too: a drain that ends
   * can come between the token's check and the handover, as a binding can.
   * So does a hand-over or `endDrain` after the drain has ended.
   */
  | { readonly code: "position_retired" }
  /**
   * A session is bound to the position, which an apply retires only once it
   * has none: a bound position drains instead, and its drain ends by its
   * session's hand-over, a person's command or its limit running out. An apply
   * that terminates the position drains it and ends that drain in the same
   * apply; no apply ends a drain already under way. Only a
   * re-apply's policy retires a position in an apply, so this is a bug where
   * it is seen.
   */
  | { readonly code: "position_session_bound" }
  /**
   * No session is bound to the position, which only a position with one
   * drains: an apply retires a key nothing holds. Only a re-apply's policy
   * drains a position, so this is a bug where it is seen.
   */
  | { readonly code: "position_session_not_bound" }
  /**
   * The position is draining: an apply no longer holds its key while a session
   * is bound to it. A binding is refused, so no session takes its place, and so
   * are a later version, a second drain and an apply's retirement: a drain
   * already under way ends only by the session's hand-over, a person's
   * command or its limit running out, never by an apply: an apply that
   * terminates a bound position drains it and ends that drain in the same
   * apply, and one that removes a draining position hands it here. Only policies
   * decide these, so it is a bug where it is seen.
   */
  | { readonly code: "position_draining" }
  /**
   * The position is not draining, which a hand-over and `endDrain`
   * both need: one bound, never bound or never created. A retired one is
   * refused as `position_retired`.
   */
  | { readonly code: "position_not_draining" }
  | { readonly code: "position_not_in_group" }
  /**
   * The session that declares a hand-over is not the draining one: an earlier
   * generation, or one never bound. A caller whose token checked can meet it,
   * as it can a charter's handover.
   */
  | { readonly code: "hand_over_session_not_current" }
  /**
   * The drain's time has not run out: its apply gave no limit, or the call's
   * time is not past the `drainEndsBy` it gave. Only the alarm and the caller
   * rule ask a drain to expire, and each asks only once it judges the time
   * past, so only a mark that came early meets it, and the alarm moves that
   * mark to the drain's time.
   */
  | { readonly code: "drain_not_expired" }
  /**
   * The position's mail is not unattended, as `attendanceOf` judges it:
   * nothing waits unread, the mail has not waited past the gap, or a listener
   * of the binding still asks.
   */
  | { readonly code: "position_attended" }
  /**
   * The mail is unattended, but not yet for {@link TELL_AFTER} since it became
   * so or since the binding, whichever is later: after a new binding, mail an
   * earlier session left may have been unattended for hours.
   */
  | { readonly code: "position_ask_lapse_recent" }
  /**
   * The binding's asks already lapsed, recorded by a {@link PositionAskLapsed}
   * of its generation, and it has not asked since: its ask kept has not moved
   * past the one that event recorded.
   */
  | { readonly code: "position_ask_lapse_told" }
  /**
   * The binding now bound has no lapse recorded: none was, or a new session
   * was bound since the lapse, which ends it. A wake is asked only for a
   * lapse.
   */
  | { readonly code: "position_not_lapsed" }
  /** The lapse recorded its session present: a session at work is never woken. */
  | { readonly code: "position_present" }
  /** The position's session asked for its mail since the lapse, so the lapse no longer stands. */
  | { readonly code: "position_asked" }
  /** A wake was already asked for this lapse: one lapse gives at most one request. */
  | { readonly code: "wake_requested" }
  /**
   * The answer or expiry names a request other than the position's last, or
   * the position has asked for none. Only the control plane's run records
   * them, for the request it made, so this is a bug where it is seen.
   */
  | { readonly code: "wake_request_unknown" }
  /** The request already has its provider's answer, which is recorded once. */
  | { readonly code: "wake_answered" }
  /** The request is already recorded as expired. */
  | { readonly code: "wake_expired" }
  /** The request has not yet waited {@link WAKE_ANSWER_WAIT} for its answer. */
  | { readonly code: "wake_answer_waiting" };

/** Create the position `position` for the apply that names it. Issued by the topology's policy, never by a caller. */
export type CreatePosition = Command & {
  readonly position: PositionId;
  readonly origin?: PositionOrigin;
} & PositionCreatedV1Payload;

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

/**
 * Hand the charter to the session of `generation` bound to `position`, at the
 * version of the topology the position is at. Issued for a session's own
 * fetch of its charter.
 */
export type HandOverCharter = Command & { readonly position: PositionId; readonly generation: number };

/**
 * Retire `position` for the apply that made `topologyVersion` of its topology
 * and no longer holds its key. Issued by the topology's policy, never by a
 * caller.
 */
export type RetirePosition = Command & { readonly position: PositionId } & PositionRetiredV1Payload;

/**
 * Begin the drain of `position` for the apply that made `topologyVersion` of
 * its topology and no longer holds its key, while a session is bound to it.
 * The drain is recorded for the session bound now. An apply's policy issues
 * {@link RemovePosition}, which drains through the same decision.
 */
export type DrainPosition = Command & {
  readonly position: PositionId;
  readonly topologyVersion: number;
  /** How long the drain may run from the apply's time; absent for a drain with no limit. */
  readonly limit?: Duration;
};

/** How an apply ends a position whose key it removes: see {@link Position.remove}. */
export type RemovalEnding = "drain" | "terminate";

/**
 * Remove `position` for the apply that made `topologyVersion` of its topology
 * and no longer holds its key, ending it as `ending` says, for the person
 * `appliedBy` names. Issued by the topology's policy, never by a caller.
 */
export type RemovePosition = Command & {
  readonly position: PositionId;
  readonly topologyVersion: number;
  readonly ending: RemovalEnding;
  readonly appliedBy: { readonly kind: "person"; readonly id: string };
  /**
   * How long the drain may run from the apply's time, for an ending of
   * `drain` whose apply gave a limit; a terminated position's drain ends at
   * once, so it takes none.
   */
  readonly limit?: Duration;
};

/**
 * Declare that the draining session of `generation` has handed over
 * `position`, which ends its drain. Issued for the session's own hand-over.
 */
export type DeclareHandOver = Command & { readonly position: PositionId; readonly generation: number };

/** End the drain of `position` by the command of the person `endedBy` names, whatever its session has done. */
export type EndDrain = Command & {
  readonly position: PositionId;
  readonly endedBy: { readonly kind: "person"; readonly id: string };
};

/**
 * End the drain of `position` because its time ran out. Issued by the alarm's
 * run of a drain's mark and by the caller rule that meets a draining session
 * past its time, never by a caller.
 */
export type ExpireDrain = Command & { readonly position: PositionId };

/**
 * Record that `position`'s asks lapsed, given what was read for it at the
 * call's time: `last_heard`'s row, absent when no session of it was ever
 * heard from, and the unread mail of the binding now current. The decision
 * judges the row itself, so an ask of an earlier generation holds nothing
 * attended. Only the control plane's run asks it, never a caller.
 */
export type LapseAsk = Command & {
  readonly position: PositionId;
  readonly heard?: LastHeard;
  readonly unread: Unread;
  /**
   * When the workspace was last opened again, where it was (#455, part 2):
   * the wait runs from it where that is later, since no session could ask
   * while the workspace was closed. The handler sets it from the workspace's
   * own stream.
   */
  readonly openedAt?: Instant;
};

/**
 * Ask a provider to wake `position`, whose asks lapsed with no session
 * present, by `method`, as request `request`: the first method the host
 * offered. `heard` is `last_heard`'s row at the call's time, read as
 * {@link LapseAsk} reads it, so an ask since the lapse is seen. Only the
 * control plane's run asks it.
 */
export type RequestWake = Command & {
  readonly position: PositionId;
  readonly request: WakeRequestId;
  readonly method: WakeMethod;
  readonly heard?: LastHeard;
};

/** Record the provider's answer to `request`. Only the control plane's run asks it, once the provider answered. */
export type AnswerWake = Command & {
  readonly position: PositionId;
  readonly request: WakeRequestId;
  readonly answer: WakeAnswer;
};

/** Record that `request` had no answer after {@link WAKE_ANSWER_WAIT}. Only the alarm asks it. */
export type ExpireWake = Command & { readonly position: PositionId; readonly request: WakeRequestId };

export type PositionWrittenEvent = DecidedEvent;

type Decision = Result<readonly PositionWrittenEvent[], PositionError>;

/** Where one session of a position stands: see {@link Position.standing}. */
export type SessionStanding = "current" | "replaced" | "retired" | "unbound";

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

  /** A current session gets its latest handover. A replaced one gets its original binding. */
  charterSequence(generation: number): number {
    if (this.state.status === "bound" || this.state.status === "draining") {
      const { session } = this.state;
      if (generation === session.generation) return session.handoverSequence ?? session.bindingPlace.sequence;
      let place = session.bindingPlace.previous;
      for (let n = session.generation - 1; place !== undefined; n--) {
        if (n === generation) return place.sequence;
        place = place.previous;
      }
    }
    throw new Error(`No binding for generation ${generation}`);
  }

  create(command: CreatePosition, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        break;
      case "created":
      case "bound":
      case "draining":
      case "retired":
        return err({ code: "position_already_created" });
      default:
        return unreachable(this.state);
    }
    // Copied field by field: the event's schema is strict, and a key the
    // command happened to carry would make the stream unloadable.
    const payload: PositionCreatedPayload = {
      origin: command.origin ?? { kind: "apply" },
      topology: command.topology,
      topologyVersion: command.topologyVersion,
      key: command.key,
      team: command.team,
      role: command.role,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "PositionCreated", v: 2, payload });
    if (!readBack.success) {
      throw new Error(`CreatePosition decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "PositionCreated",
        v: 2,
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
      case "retired":
        return err({ code: "position_retired" });
      case "draining":
        return err({ code: "position_draining" });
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
      boundBy: sourceOf(command.boundBy),
      charterVersion: this.state.topologyVersion,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "SessionBound", v: 4, payload });
    if (!readBack.success) {
      throw new Error(`BindSession decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "SessionBound",
        v: 4,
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
      case "retired":
        return err({ code: "position_retired" });
      // An apply no longer holds a draining position's key, so it never carries it forward.
      case "draining":
        return err({ code: "position_draining" });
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
   * Hand the current session its charter, at the version of the topology the
   * position is at, which may be later than the one its binding recorded.
   * Only the session bound now is handed one: see {@link Position.standing}.
   */
  handOverCharter(command: HandOverCharter, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "retired":
        return err({ code: "position_retired" });
      // A draining session is still handed its charter, at the version the position last held.
      case "created":
      case "bound":
      case "draining":
        break;
      default:
        return unreachable(this.state);
    }
    if (this.standing(command.generation) !== "current") return err({ code: "charter_session_not_current" });
    // Copied field by field, as the creation's payload is: the event's schema
    // is strict, and a key the command happened to carry would make the stream
    // unloadable.
    const payload: CharterHandedOverPayload = {
      generation: command.generation,
      charterVersion: this.state.topologyVersion,
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "CharterHandedOver", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`HandOverCharter decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "CharterHandedOver",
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
   * Retire the position for an apply that no longer holds its key. Only a
   * position with no session bound is retired, and only by a version later
   * than the one it is at; a retired position stays at the version it last
   * held.
   */
  retire(command: RetirePosition, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "retired":
        return err({ code: "position_retired" });
      case "bound":
        return err({ code: "position_session_bound" });
      // A drain already under way ends only by its session's hand-over, a person's command or its limit running
      // out: an apply that terminates a bound position ends the drain it begins in the same apply. Reaching here
      // from an apply is a bug, and the refusal throws in its policy and rolls the apply back.
      case "draining":
        return err({ code: "position_draining" });
      case "created":
        break;
      default:
        return unreachable(this.state);
    }
    if (command.topologyVersion <= this.state.topologyVersion) return err({ code: "position_version_not_later" });
    // Copied field by field, as the creation's payload is: the event's schema
    // is strict, and a key the command happened to carry would make the stream
    // unloadable.
    const payload: PositionRetiredPayload = { topologyVersion: command.topologyVersion, ended: { by: "apply" } };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "PositionRetired", v: 2, payload });
    if (!readBack.success) {
      throw new Error(`RetirePosition decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "PositionRetired",
        v: 2,
        stream: Position.stream(command.position),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Begin the position's drain for an apply that no longer holds its key while
   * a session is bound to it, recorded for that session. Only a bound position
   * drains, and only by a version later than the one it is at; a draining
   * position stays at the version it last held, at which it is judged.
   */
  drain(command: DrainPosition, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "retired":
        return err({ code: "position_retired" });
      case "created":
        return err({ code: "position_session_not_bound" });
      case "draining":
        return err({ code: "position_draining" });
      case "bound":
        break;
      default:
        return unreachable(this.state);
    }
    if (command.topologyVersion <= this.state.topologyVersion) return err({ code: "position_version_not_later" });
    // Copied field by field, as the creation's payload is: the event's schema
    // is strict, and a key the command happened to carry would make the stream
    // unloadable.
    const generation = this.state.session.generation;
    const payload: PositionDrainAppliedPayload =
      command.limit === undefined
        ? { topologyVersion: command.topologyVersion, generation }
        : {
            topologyVersion: command.topologyVersion,
            generation,
            drainEndsBy: addDuration(context.now, command.limit),
          };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Position.events.safeParse({ type: "PositionDrainApplied", v: 2, payload });
    if (!readBack.success) {
      throw new Error(`DrainPosition decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "PositionDrainApplied",
        v: 2,
        stream: Position.stream(command.position),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Remove the position for an apply that no longer holds its key (24 Dec
   * 2026, #259). A position with no session bound is retired, whatever the
   * apply asked, since there is no session to drain or cut off. A bound one
   * drains, recorded for its session; terminated, its drain also ends at
   * once, by a retirement asserted by the owner who applied, as an owner's
   * end of a drain is. Refused as a retirement is otherwise.
   */
  remove(command: RemovePosition, context: CallContext): Decision {
    if (this.state.status !== "bound") return this.retire(command, context);
    // Field by field, so a key the command happened to carry cannot reach
    // the drain's event, and a limit reaches it only for a drain that runs.
    const drain: DrainPosition = {
      commandId: command.commandId,
      position: command.position,
      topologyVersion: command.topologyVersion,
      ...(command.ending === "drain" && command.limit !== undefined ? { limit: command.limit } : {}),
    };
    const drained = this.drain(drain, context);
    if (!drained.ok || command.ending === "drain") return drained;
    // Field by field, so a key the command happened to carry cannot reach the event.
    const appliedBy = { kind: "person", id: command.appliedBy.id } as const;
    return ok([
      ...drained.value,
      endOfDrain({
        command,
        drainAppliedIn: command.topologyVersion,
        assertedBy: appliedBy,
        context,
        decidedBy: "RemovePosition",
      }),
    ]);
  }

  /**
   * A group session retires directly. A draining session ends its drain with the
   * declaration, asserted by the position, then the retirement, asserted by
   * the control plane, which leaves the position with no session. Only the
   * session the drain was recorded for may declare it.
   */
  declareHandOver(command: DeclareHandOver, context: CallContext): Decision {
    if (this.state.status === "bound" && this.state.origin.kind === "join") {
      if (command.generation !== this.state.session.generation) return err({ code: "hand_over_session_not_current" });
      return ok([endOfSession(command, this.state, "hand_over", { kind: "position", id: command.position }, context)]);
    }
    const draining = this.#draining();
    if (!draining.ok) return draining;
    if (command.generation !== draining.value.session.generation) {
      return err({ code: "hand_over_session_not_current" });
    }
    const declared: PositionHandOverDeclaredPayload = { generation: command.generation };
    return ok([
      readBack(
        {
          type: "PositionHandOverDeclared",
          v: 1,
          stream: Position.stream(command.position),
          assertedBy: { kind: "position", id: command.position },
          occurredAt: context.now,
          commandId: command.commandId,
          payload: declared,
        },
        "DeclareHandOver",
      ),
      endOfDrain({
        command,
        drainAppliedIn: draining.value.drainAppliedIn,
        assertedBy: { kind: "control_plane" },
        context,
        decidedBy: "DeclareHandOver",
      }),
    ]);
  }

  /** The invite chose this silent group seat for replacement in this transaction. */
  replaceSession(command: Command & { readonly position: PositionId }, context: CallContext): PositionRetired {
    if (
      this.state.status !== "bound" ||
      this.state.origin.kind !== "join" ||
      this.state.session.boundBy.kind !== "standing_invite"
    )
      throw new Error("Standing replacement requires a bound group seat");
    return endOfSession(command, this.state, "replaced", { kind: "control_plane" }, context);
  }

  /** Only a live group session may be ended outside a drain. */
  endSession(command: EndDrain, context: CallContext): Decision {
    if (this.state.status === "retired") return err({ code: "position_retired" });
    if (this.state.status !== "bound" || this.state.origin.kind !== "join")
      return err({ code: "position_not_in_group" });
    return ok([endOfSession(command, this.state, "owner", { kind: "person", id: command.endedBy.id }, context)]);
  }

  /**
   * End the drain by a person's command, whatever the session has done: the
   * retirement alone, asserted by the caller, which leaves the position with
   * no session. Whether the caller may manage the topology is the operation's
   * check; the position judges only that it is draining.
   */
  endDrain(command: EndDrain, context: CallContext): Decision {
    const draining = this.#draining();
    if (!draining.ok) return draining;
    // Field by field, so a key the command happened to carry cannot reach the event.
    const endedBy = { kind: "person", id: command.endedBy.id } as const;
    return ok([
      endOfDrain({
        command,
        drainAppliedIn: draining.value.drainAppliedIn,
        assertedBy: endedBy,
        context,
        decidedBy: "EndDrain",
      }),
    ]);
  }

  /**
   * End the drain because its time ran out (25 Dec 2026, #297): the expiry,
   * then the retirement, both asserted by the control plane. Only a drain whose
   * apply gave a limit expires, and only once the call's time is past it: a
   * hand-over at `drainEndsBy` itself is still taken.
   */
  expireDrain(command: ExpireDrain, context: CallContext): Decision {
    const draining = this.#draining();
    if (!draining.ok) return draining;
    const { drainEndsBy, session, drainAppliedIn } = draining.value;
    if (drainEndsBy === undefined || context.now <= drainEndsBy) return err({ code: "drain_not_expired" });
    const expired: PositionDrainExpiredPayload = { generation: session.generation };
    return ok([
      readBack(
        {
          type: "PositionDrainExpired",
          v: 1,
          stream: Position.stream(command.position),
          assertedBy: { kind: "control_plane" },
          occurredAt: context.now,
          commandId: command.commandId,
          payload: expired,
        },
        "ExpireDrain",
      ),
      endOfDrain({
        command,
        drainAppliedIn,
        assertedBy: { kind: "control_plane" },
        context,
        decidedBy: "ExpireDrain",
      }),
    ]);
  }

  /**
   * The generation of the session that holds this position, bound or
   * draining, whose mail a telling reads; or nothing when no session holds it.
   */
  heldBy(): number | undefined {
    return this.state.status === "bound" || this.state.status === "draining"
      ? this.state.session.generation
      : undefined;
  }

  /**
   * Whether the alarm should judge this position's unread mail: a session
   * holds it, bound or draining, and that session's lapse is not recorded
   * without an ask since. Says which generation holds it, for reading the
   * session's mail and ask, and when it was bound, from which {@link lapseAsk}
   * waits at the earliest; or nothing. `heard` and `now` read the ask kept as
   * {@link lapseAsk} reads it.
   */
  unaskedWatch(seen: {
    readonly heard?: LastHeard;
    readonly now: Instant;
  }): { readonly generation: number; readonly boundAt: Instant } | undefined {
    if (this.state.status !== "bound" && this.state.status !== "draining") return undefined;
    const { session } = this.state;
    const { lastAskedAt } = listeningOf({ generation: session.generation, heard: seen.heard, now: seen.now });
    return lapseTold(session, lastAskedAt) ? undefined : { generation: session.generation, boundAt: session.boundAt };
  }

  /**
   * Whether a person is still to be told of this position's lapse (#14, step
   * 2, change 4): a session holds it, bound or draining, its lapse is recorded
   * for that session's generation, and it has not asked since, as
   * {@link unaskedWatch} reads the ask kept. Says where the position sits and
   * which generation lapsed, or nothing: a session bound since, or an ask
   * since, is one no person needs telling of.
   */
  lapseToTell(seen: { readonly heard?: LastHeard; readonly now: Instant }):
    | {
        readonly topology: TopologyName;
        readonly key: PositionKey;
        readonly team: TeamPath;
        readonly role: RoleName;
        readonly generation: number;
      }
    | undefined {
    if (this.state.status !== "bound" && this.state.status !== "draining") return undefined;
    const { session, topology, key, team, role } = this.state;
    const { lastAskedAt } = listeningOf({ generation: session.generation, heard: seen.heard, now: seen.now });
    if (!lapseTold(session, lastAskedAt)) return undefined;
    return { topology, key, team, role, generation: session.generation };
  }

  /**
   * Record that the position's asks lapsed (#14, step 2): its mail has been
   * unattended, as `attendanceOf` judges it for the owner's list, for
   * {@link TELL_AFTER}, and its binding has not already been recorded so
   * without asking since. A draining position's session still holds its mail,
   * so it decides as a bound one does. The ask kept is read through
   * `listeningOf` for the binding's generation, so a replaced session's ask
   * holds nothing attended, and the event records none for the new session.
   * The wait runs from the later of the mail's unattended time and the
   * binding, so a session just bound, which has had no time to ask, is not
   * recorded for mail an earlier session left unread.
   */
  lapseAsk(command: LapseAsk, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "created":
        return err({ code: "position_session_not_bound" });
      case "retired":
        return err({ code: "position_retired" });
      case "bound":
      case "draining":
        break;
      default:
        return unreachable(this.state);
    }
    const { session } = this.state;
    const { heard, unread } = command;
    const now = context.now;
    const seen = { generation: session.generation, heard, now };
    const listening = listeningOf(seen);
    const attendance = attendanceOf({ unread, listening, now });
    if (unread.kind === "none" || attendance.kind !== "unattended") return err({ code: "position_attended" });
    // A session just bound has had no time to ask, whatever the mail's age: mail an earlier session took is
    // unread for it too, so the wait runs from the later of the two, as a listener armed again waits, and the
    // event records that later time as when the mail was unattended, since an earlier session's asks, which
    // `attendanceOf` is not given, may have attended it until the binding.
    // A workspace opened again since starts the wait afresh too: while it was closed, no session could ask.
    const waitFrom = latest([
      session.boundAt,
      attendance.since,
      ...(command.openedAt === undefined ? [] : [command.openedAt]),
    ]);
    if (now < addDuration(waitFrom, TELL_AFTER)) return err({ code: "position_ask_lapse_recent" });
    const { lastAskedAt } = listening;
    if (lapseTold(session, lastAskedAt)) return err({ code: "position_ask_lapse_told" });
    const lapsed: PositionAskLapsedPayload = {
      generation: session.generation,
      ...(lastAskedAt === undefined ? {} : { askedAt: lastAskedAt }),
      present: presenceOf(seen).present,
      unread: unread.count,
      unreadSince: unread.oldestAt,
      unattendedSince: waitFrom,
      gap: UNREAD_GAP,
      tellAfter: TELL_AFTER,
    };
    return ok([
      readBack(
        {
          type: "PositionAskLapsed",
          v: 1,
          stream: Position.stream(command.position),
          assertedBy: { kind: "control_plane" },
          occurredAt: now,
          commandId: command.commandId,
          payload: lapsed,
        },
        "LapseAsk",
      ),
    ]);
  }

  /**
   * Ask for a wake of the position whose asks lapsed with no session present
   * (#14, step 3). A session holds it bound, since a draining position takes
   * no new session (`position_draining`); its binding's lapse is recorded,
   * with its session not present; the lapse still stands, as
   * {@link lapseToTell} reads it (`position_asked`); no session was heard
   * from within the presence window (`position_present`); and no wake was
   * asked for that lapse, which its generation and ask kept name. So a lapse gives at most one request,
   * however much mail waits. The event is recorded before the provider is
   * called.
   */
  requestWake(command: RequestWake, context: CallContext): Decision {
    const wanted = this.#wakeWanted({ heard: command.heard, now: context.now });
    if (!wanted.ok) return wanted;
    const { session, lapse } = wanted.value;
    const payload: WakeRequestedPayload = {
      request: command.request,
      generation: session.generation,
      ...(lapse.askedAt === undefined ? {} : { askedAt: lapse.askedAt }),
      method: command.method,
    };
    return ok([
      readBack(
        {
          type: "WakeRequested",
          v: 1,
          stream: Position.stream(command.position),
          assertedBy: { kind: "control_plane" },
          occurredAt: context.now,
          commandId: command.commandId,
          payload,
        },
        "RequestWake",
      ),
    ]);
  }

  /**
   * Whether a wake is to be asked for the position now, as {@link requestWake}
   * judges it: the target to name to the host; or, where the only reason
   * against is a session heard from within the presence window since the
   * lapse, the moment that window ends, when the lapse is judged again; or
   * nothing. A heartbeat thus puts the wake off and never ends it: a session
   * heard from once and then gone is still woken, and only an ask, a new
   * binding or a retirement takes the wake away. `heard` and `now` read the
   * ask kept as {@link lapseToTell} reads it.
   */
  wakeJudgement(seen: {
    readonly position: PositionId;
    readonly heard?: LastHeard;
    readonly now: Instant;
  }): WakeJudgement {
    if (this.state.status !== "bound") return { kind: "none" };
    const { topology, key, team, role, session } = this.state;
    const target = { position: seen.position, topology, key, team, role, generation: session.generation };
    const wanted = this.#wakeWanted(seen);
    if (wanted.ok) return { kind: "ask", target };
    // `position_present` is also the refusal for a lapse recorded with its session present, which no wait mends.
    if (wanted.error.code !== "position_present" || this.state.session.askLapsed?.present !== false) {
      return { kind: "none" };
    }
    const { lastHeardAt } = presenceOf({ generation: this.state.session.generation, heard: seen.heard, now: seen.now });
    if (lastHeardAt === undefined) throw new Error(`Position ${seen.position} is present and was never heard from`);
    return { kind: "wait", target, until: presenceEnds(lastHeardAt) };
  }

  // The session and lapse a wake is to be asked for, or why none is.
  #wakeWanted(seen: { readonly heard?: LastHeard | undefined; readonly now: Instant }): Result<
    {
      readonly session: BoundSession;
      readonly lapse: NonNullable<BoundSession["askLapsed"]>;
    },
    PositionError
  > {
    switch (this.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "created":
        return err({ code: "position_session_not_bound" });
      case "retired":
        return err({ code: "position_retired" });
      // No new session can take a draining position, so a wake would start one for nothing (the lead's ruling on
      // PR #461): none is asked, and the telling reads as it did before.
      case "draining":
        return err({ code: "position_draining" });
      case "bound":
        break;
      default:
        return unreachable(this.state);
    }
    const { session, wake } = this.state;
    const lapse = session.askLapsed;
    if (lapse === undefined) return err({ code: "position_not_lapsed" });
    if (lapse.present) return err({ code: "position_present" });
    // A session that came back since the lapse is not woken: one that asked for its mail, or one heard from at all
    // within the presence window, as a heartbeat is, since a session at work is never woken. The ask is judged
    // first, so `position_present` here says the lapse still stands.
    const contact = { generation: session.generation, heard: seen.heard, now: seen.now };
    const { lastAskedAt } = listeningOf(contact);
    if (!lapseTold(session, lastAskedAt)) return err({ code: "position_asked" });
    if (presenceOf(contact).present) return err({ code: "position_present" });
    if (wake !== undefined && wake.generation === session.generation && wake.askedAt === lapse.askedAt) {
      return err({ code: "wake_requested" });
    }
    return ok({ session, lapse });
  }

  /**
   * Record the provider's answer to the position's last wake request,
   * asserted by the provider its method names. An answer is recorded once,
   * and still after the binding it was for ended, which may happen while
   * the run that asked waits for it. The model would take one after the
   * request expired too, but the core brings none: an answer that comes
   * after the run's wait is not kept.
   */
  answerWake(command: AnswerWake, context: CallContext): Decision {
    const held = this.#wakeHeld(command.request);
    if (!held.ok) return held;
    if (held.value.answer !== undefined) return err({ code: "wake_answered" });
    const base = {
      stream: Position.stream(command.position),
      assertedBy: { kind: "provider", id: held.value.method },
      occurredAt: context.now,
      commandId: command.commandId,
    } as const;
    const { answer } = command;
    switch (answer.kind) {
      case "accepted": {
        const payload: WakeAcceptedPayload = {
          request: command.request,
          ...(answer.session === undefined ? {} : { session: answer.session }),
          ...(answer.link === undefined ? {} : { link: answer.link }),
        };
        return ok([readBack({ ...base, type: "WakeAccepted", v: 1, payload }, "AnswerWake")]);
      }
      case "not_applicable": {
        const payload: WakeRejectedPayload = { request: command.request, reason: { kind: "not_applicable" } };
        const assertedBy = answer.judgedBy === "adapter" ? ({ kind: "control_plane" } as const) : base.assertedBy;
        return ok([readBack({ ...base, assertedBy, type: "WakeRejected", v: 1, payload }, "AnswerWake")]);
      }
      case "rejected": {
        const payload: WakeRejectedPayload = {
          request: command.request,
          reason: { kind: "refused", code: answer.code },
        };
        return ok([readBack({ ...base, type: "WakeRejected", v: 1, payload }, "AnswerWake")]);
      }
      default:
        return unreachable(answer);
    }
  }

  /**
   * Record that the position's last wake request had no answer after
   * {@link WAKE_ANSWER_WAIT}: not before, and not once it has its answer or
   * its expiry. It is not tried again.
   */
  expireWake(command: ExpireWake, context: CallContext): Decision {
    const held = this.#wakeHeld(command.request);
    if (!held.ok) return held;
    if (held.value.answer !== undefined) return err({ code: "wake_answered" });
    if (held.value.expiredAt !== undefined) return err({ code: "wake_expired" });
    // A time before the request, which a clock set back can give, has waited none.
    const waited = duration(context.now - held.value.requestedAt);
    if (!waited.ok || waited.value < WAKE_ANSWER_WAIT) return err({ code: "wake_answer_waiting" });
    const payload: WakeExpiredPayload = { request: command.request, waited: waited.value };
    return ok([
      readBack(
        {
          type: "WakeExpired",
          v: 1,
          stream: Position.stream(command.position),
          assertedBy: { kind: "control_plane" },
          occurredAt: context.now,
          commandId: command.commandId,
          payload,
        },
        "ExpireWake",
      ),
    ]);
  }

  /** The position's last wake request, when `request` names it. */
  #wakeHeld(request: WakeRequestId): Result<WakeHeld, PositionError> {
    if (this.state.status === "absent") return err({ code: "position_unknown" });
    const wake = this.state.status === "created" ? undefined : this.state.wake;
    if (wake === undefined || wake.request !== request) return err({ code: "wake_request_unknown" });
    return ok(wake);
  }

  /**
   * What became of the wake asked for the session's lapse, for a telling:
   * absent where none was asked for that lapse, as with `noProviders`.
   */
  wakeOfLapse(): WakeHeld | undefined {
    if (this.state.status !== "bound" && this.state.status !== "draining") return undefined;
    const { session, wake } = this.state;
    const lapse = session.askLapsed;
    if (lapse === undefined || wake === undefined) return undefined;
    return wake.generation === session.generation && wake.askedAt === lapse.askedAt ? wake : undefined;
  }

  #draining(): Result<Extract<PositionState, { readonly status: "draining" }>, PositionError> {
    switch (this.state.status) {
      case "draining":
        return ok(this.state);
      case "retired":
        return err({ code: "position_retired" });
      case "absent":
      case "created":
      case "bound":
        return err({ code: "position_not_draining" });
      default:
        return unreachable(this.state);
    }
  }

  /**
   * The version of the charter last handed over to the bound session: that of
   * a later `CharterHandedOver` when there is one, else the one its binding
   * records, since report-in is the first handover. Absent while no session is
   * bound, and for a binding recorded as version 1, which was given no
   * charter, until one is handed over.
   */
  lastCharterVersion(): number | undefined {
    switch (this.state.status) {
      case "absent":
      case "created":
      case "retired":
        return undefined;
      case "bound":
      case "draining":
        return this.state.session.charterHandedOver ?? this.state.session.charterVersion;
      default:
        return unreachable(this.state);
    }
  }

  /**
   * Why the mail no session of this retired position collected goes back to
   * its senders: how its drain ended, or `no_session` for a position an
   * apply retired with no session bound (24 Dec 2026, #259). Absent while it
   * has not retired. A group returns even mail its session collected.
   * A direct session end only has that meaning on a position opened by a join.
   * Earlier generations still return as session_replaced through lastBound.
   */
  returnReason(): ReturnReason | "replaced" | undefined {
    const { state } = this;
    if (state.status !== "retired") return undefined;
    if (state.retiredBy === "session_end") {
      if (state.origin.kind !== "join") return undefined;
      return state.sessionEndedBy === "replaced" ? "replaced" : RETURN_REASONS[state.sessionEndedBy];
    }
    return state.retiredBy === "apply" ? "no_session" : RETURN_REASONS[state.drainEndedBy];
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
   * position, a draining one included, which still holds it until its drain
   * ends; `replaced` once a later binding does; `retired` for the last
   * session of a position whose drain ended, which held it to the end; and
   * `unbound` for a generation the position never bound, or a position with
   * no session, one retired with none included. A session a later binding
   * replaced stays `replaced` after its position retires. What a draining
   * session may do is judged from the position's status, not from its
   * standing.
   */
  standing(generation: number): SessionStanding {
    switch (this.state.status) {
      case "absent":
      case "created":
        return "unbound";
      case "retired": {
        if (this.state.retiredBy === "apply") return "unbound";
        const last = this.state.lastGeneration;
        if (generation === last) return "retired";
        return earlier(generation, last) ? "replaced" : "unbound";
      }
      case "bound":
      case "draining": {
        const current = this.state.session.generation;
        if (generation === current) return "current";
        return earlier(generation, current) ? "replaced" : "unbound";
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
        // A draining position is never bound again: the decision refuses it first.
        if (this.state.status === "absent" || this.state.status === "retired" || this.state.status === "draining") {
          throw new Error(`SessionBound cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const next = nextGeneration(this.state);
        if (event.payload.generation !== next) {
          throw new Error(`SessionBound gives generation ${event.payload.generation} where ${next} is next, ${at}`);
        }
        const { topology, topologyVersion, key, team, role, origin } = this.state;
        return new Position({
          status: "bound",
          topology,
          topologyVersion,
          key,
          team,
          role,
          origin,
          ...(this.state.status === "bound" && this.state.wake !== undefined ? { wake: this.state.wake } : {}),
          session: {
            ...event.payload,
            boundAt: event.occurredAt,
            bindingPlace: {
              sequence: event.sequence,
              ...(this.state.status === "bound" ? { previous: this.state.session.bindingPlace } : {}),
            },
          },
        });
      }
      case "PositionVersionApplied": {
        // An apply no longer holds a draining position's key, so it never carries it forward.
        if (this.state.status === "absent" || this.state.status === "retired" || this.state.status === "draining") {
          throw new Error(`PositionVersionApplied cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const { topologyVersion } = event.payload;
        if (topologyVersion <= this.state.topologyVersion) {
          throw new Error(
            `PositionVersionApplied gives version ${topologyVersion} to a position at version ${this.state.topologyVersion}, ${at}`,
          );
        }
        return new Position({ ...this.state, topologyVersion });
      }
      case "CharterHandedOver": {
        if (this.state.status !== "bound" && this.state.status !== "draining") {
          throw new Error(`CharterHandedOver cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const { generation, charterVersion } = event.payload;
        if (generation !== this.state.session.generation) {
          throw new Error(
            `CharterHandedOver gives generation ${generation} to a session of generation ${this.state.session.generation}, ${at}`,
          );
        }
        if (charterVersion !== this.state.topologyVersion) {
          throw new Error(
            `CharterHandedOver gives version ${charterVersion} of a position at version ${this.state.topologyVersion}, ${at}`,
          );
        }
        return new Position({
          ...this.state,
          session: { ...this.state.session, charterHandedOver: charterVersion, handoverSequence: event.sequence },
        });
      }
      case "PositionRetired": {
        // Stored events arrive upcast. A historical event folded directly may still give version 1.
        const { ended, topologyVersion: version } =
          event.v === 1 ? upcastPositionRetiredV1(event.payload) : event.payload;
        switch (ended.by) {
          case "earlier":
            // The state alone says which of the two paths below version 1 took.
            break;
          case "apply":
            if (this.state.status !== "created")
              throw new Error(`PositionRetired by apply requires an unbound position, ${at}`);
            break;
          case "drain_end":
            if (this.state.status !== "draining")
              throw new Error(`PositionRetired by drain_end requires a drain, ${at}`);
            break;
          case "hand_over":
          case "owner":
          case "replaced": {
            if (
              this.state.status !== "bound" ||
              this.state.session.generation !== ended.generation ||
              this.state.topologyVersion !== version
            ) {
              throw new Error(
                `PositionRetired by ${ended.by} requires generation ${ended.generation} bound at version ${version}, ${at}`,
              );
            }
            const { session, ...position } = this.state;
            return new Position({
              ...position,
              status: "retired",
              retiredBy: "session_end",
              retiredIn: version,
              lastGeneration: session.generation,
              sessionEndedBy: ended.by,
            });
          }
          default:
            return unreachable(ended);
        }
        if (this.state.status === "draining") {
          if (event.payload.topologyVersion !== this.state.drainAppliedIn) {
            throw new Error(
              `PositionRetired gives version ${event.payload.topologyVersion} to a drain begun in version ${this.state.drainAppliedIn}, ${at}`,
            );
          }
          const {
            topology,
            topologyVersion,
            key,
            team,
            role,
            origin,
            session,
            drainAppliedIn,
            handOverDeclared,
            drainExpired,
            wake,
          } = this.state;
          return new Position({
            status: "retired",
            topology,
            topologyVersion,
            key,
            team,
            role,
            origin,
            ...(wake === undefined ? {} : { wake }),
            retiredBy: "drain_end",
            retiredIn: drainAppliedIn,
            lastGeneration: session.generation,
            drainEndedBy: handOverDeclared === true ? "hand_over" : drainExpired === true ? "expired" : "owner",
          });
        }
        if (this.state.status !== "created") {
          throw new Error(`PositionRetired cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const retiredIn = event.payload.topologyVersion;
        if (retiredIn <= this.state.topologyVersion) {
          throw new Error(
            `PositionRetired gives version ${retiredIn} to a position at version ${this.state.topologyVersion}, ${at}`,
          );
        }
        const { topology, topologyVersion, key, team, role, origin } = this.state;
        return new Position({
          status: "retired",
          topology,
          topologyVersion,
          key,
          team,
          role,
          origin,
          retiredBy: "apply",
          retiredIn,
        });
      }
      case "PositionDrainApplied": {
        // Only a bound position drains, so a second drain throws too.
        if (this.state.status !== "bound") {
          throw new Error(`PositionDrainApplied cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const { topologyVersion, generation, drainEndsBy } = event.payload;
        if (topologyVersion <= this.state.topologyVersion) {
          throw new Error(
            `PositionDrainApplied gives version ${topologyVersion} to a position at version ${this.state.topologyVersion}, ${at}`,
          );
        }
        if (generation !== this.state.session.generation) {
          throw new Error(
            `PositionDrainApplied gives generation ${generation} to a session of generation ${this.state.session.generation}, ${at}`,
          );
        }
        const draining = { ...this.state, status: "draining", drainAppliedIn: topologyVersion } as const;
        return new Position(drainEndsBy === undefined ? draining : { ...draining, drainEndsBy });
      }
      case "PositionHandOverDeclared": {
        // Only the draining session declares a hand-over, once, and the
        // retirement that ends the drain follows it in the same command.
        if (this.state.status !== "draining") {
          throw new Error(`PositionHandOverDeclared cannot follow a position that is ${this.state.status}, ${at}`);
        }
        if (this.state.handOverDeclared === true || this.state.drainExpired === true) {
          throw new Error(`PositionHandOverDeclared cannot follow a drain already ending, ${at}`);
        }
        if (event.payload.generation !== this.state.session.generation) {
          throw new Error(
            `PositionHandOverDeclared gives generation ${event.payload.generation} to a session of generation ${this.state.session.generation}, ${at}`,
          );
        }
        return new Position({ ...this.state, handOverDeclared: true });
      }
      case "PositionDrainExpired": {
        // Only a drain its apply gave a limit expires, once, with no hand-over
        // declared, and the retirement that ends it follows in the same command.
        if (this.state.status !== "draining") {
          throw new Error(`PositionDrainExpired cannot follow a position that is ${this.state.status}, ${at}`);
        }
        if (this.state.drainEndsBy === undefined) {
          throw new Error(`PositionDrainExpired cannot follow a drain given no limit, ${at}`);
        }
        if (this.state.handOverDeclared === true || this.state.drainExpired === true) {
          throw new Error(`PositionDrainExpired cannot follow a drain already ending, ${at}`);
        }
        if (event.payload.generation !== this.state.session.generation) {
          throw new Error(
            `PositionDrainExpired gives generation ${event.payload.generation} to a session of generation ${this.state.session.generation}, ${at}`,
          );
        }
        return new Position({ ...this.state, drainExpired: true });
      }
      case "PositionAskLapsed": {
        if (this.state.status !== "bound" && this.state.status !== "draining") {
          throw new Error(`PositionAskLapsed cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const { generation, askedAt } = event.payload;
        if (generation !== this.state.session.generation) {
          throw new Error(
            `PositionAskLapsed gives generation ${generation} to a session of generation ${this.state.session.generation}, ${at}`,
          );
        }
        const { present } = event.payload;
        const askLapsed = askedAt === undefined ? { present } : { askedAt, present };
        return new Position({ ...this.state, session: { ...this.state.session, askLapsed } });
      }
      case "WakeRequested": {
        // Only a lapse with no session present asks, once, for the binding bound, of a position that does not drain.
        if (this.state.status !== "bound") {
          throw new Error(`WakeRequested cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const { generation, askedAt } = event.payload;
        const lapse = this.state.session.askLapsed;
        if (generation !== this.state.session.generation || lapse === undefined || lapse.askedAt !== askedAt) {
          throw new Error(`WakeRequested names a lapse the position does not hold, ${at}`);
        }
        if (lapse.present) throw new Error(`WakeRequested follows a lapse that found its session present, ${at}`);
        return new Position({ ...this.state, wake: { ...event.payload, requestedAt: event.occurredAt } });
      }
      case "WakeAccepted":
      case "WakeRejected":
      case "WakeExpired": {
        // An answer may come late: after the expiry, a new binding or the retirement.
        if (this.state.status === "absent" || this.state.status === "created") {
          throw new Error(`${event.type} cannot follow a position that is ${this.state.status}, ${at}`);
        }
        const { wake } = this.state;
        if (wake === undefined || wake.request !== event.payload.request) {
          throw new Error(`${event.type} names a request the position did not last make, ${at}`);
        }
        if (wake.answer !== undefined || (event.type === "WakeExpired" && wake.expiredAt !== undefined)) {
          throw new Error(
            `${event.type} follows a request already ${wake.answer === undefined ? "expired" : "answered"}, ${at}`,
          );
        }
        return new Position({ ...this.state, wake: answered(wake, event) });
      }
      default:
        return unreachable(event);
    }
  }
}

/** The reason a return gives for each way a drain ends. */
const RETURN_REASONS: { readonly [Ended in DrainEndedBy]: ReturnReason } = {
  hand_over: "hand_over",
  owner: "owner_ended",
  expired: "drain_expired",
};

// Copied field by field, so a key the command happened to carry never reaches
// the strict schema.
function sourceOf(source: SessionSource): SessionSource {
  switch (source.kind) {
    case "enrolment_code":
      return { kind: "enrolment_code", id: source.id };
    case "role_invite":
      return { kind: "role_invite", id: source.id };
    case "standing_invite":
      return { kind: "standing_invite", id: source.id };
    default:
      return unreachable(source);
  }
}

/** The generation the next binding takes: 1 for a position never bound, else one past the bound session's. */
function nextGeneration(state: Exclude<PositionState, { readonly status: "absent" | "draining" | "retired" }>): number {
  return state.status === "bound" ? state.session.generation + 1 : 1;
}

/** A group session ends at the version it holds, even when its charter is older. */
function endOfSession(
  command: Command & { readonly position: PositionId },
  state: Extract<PositionState, { status: "bound" }>,
  by: SessionEnd,
  assertedBy: PositionRetired["assertedBy"],
  context: CallContext,
): PositionRetired {
  return readBack(
    {
      type: "PositionRetired",
      v: 2,
      stream: Position.stream(command.position),
      assertedBy,
      occurredAt: context.now,
      commandId: command.commandId,
      payload: { topologyVersion: state.topologyVersion, ended: { by, generation: state.session.generation } },
    },
    "EndGroupSession",
  );
}

/** The retirement that ends a drain, at the version whose apply began it, asserted by whoever ended it. */
function endOfDrain({
  command,
  drainAppliedIn,
  assertedBy,
  context,
  decidedBy,
}: {
  readonly command: Command & { readonly position: PositionId };
  readonly drainAppliedIn: number;
  readonly assertedBy: PositionRetired["assertedBy"];
  readonly context: CallContext;
  readonly decidedBy: string;
}): PositionRetired {
  const payload: PositionRetiredPayload = { topologyVersion: drainAppliedIn, ended: { by: "drain_end" } };
  return readBack(
    {
      type: "PositionRetired",
      v: 2,
      stream: Position.stream(command.position),
      assertedBy,
      occurredAt: context.now,
      commandId: command.commandId,
      payload,
    },
    decidedBy,
  );
}

// Read back as a load will read it, so an event the model could not load is
// never appended: that would make every later load of the stream throw.
function readBack<E extends PositionWrittenEvent>(event: E, decidedBy: string): E {
  const read = Position.events.safeParse({ type: event.type, v: event.v, payload: event.payload });
  if (!read.success) {
    throw new Error(`${decidedBy} decided an event its own schema refuses:\n${z.prettifyError(read.error)}`);
  }
  return event;
}

// Whether `session`'s lapse stands, as `lapseStands` judges it, its ask kept
// being `lastAskedAt` as `listeningOf` reads it for its generation.
function lapseTold(
  session: { readonly askLapsed?: { readonly askedAt?: Instant } },
  lastAskedAt: Instant | undefined,
): boolean {
  return lapseStands({ lapse: session.askLapsed, lastAskedAt });
}

// The request `wake` as `event`, an answer or an expiry, leaves it.
function answered(wake: WakeHeld, event: StoredEvent<WakeAccepted | WakeRejected | WakeExpired>): WakeHeld {
  const at = event.occurredAt;
  switch (event.type) {
    case "WakeAccepted": {
      const { session, link } = event.payload;
      const answer: WakeAnswered = {
        kind: "accepted",
        at,
        ...(session === undefined ? {} : { session }),
        ...(link === undefined ? {} : { link }),
      };
      return { ...wake, answer };
    }
    case "WakeRejected":
      return { ...wake, answer: { kind: "rejected", at, reason: event.payload.reason } };
    case "WakeExpired":
      return { ...wake, expiredAt: at };
    default:
      return unreachable(event);
  }
}

/** Whether `generation` names a session bound before the one of `later`. */
function earlier(generation: number, later: number): boolean {
  return Number.isSafeInteger(generation) && generation >= 1 && generation < later;
}

// The latest of instants, of which there is at least one.
function latest(instants: readonly [Instant, ...Instant[]]): Instant {
  return instants.reduce((later, at) => (later < at ? at : later));
}
