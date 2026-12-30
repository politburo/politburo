import { z } from "zod";
import { type EnrolmentCodeId, enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { type Caller, isPersonId, type RecordedPerson } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import type { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import type { RoleBindings } from "../role-bindings/role-bindings.ts";
import type { Secret } from "../secret/secret.ts";
import { addDuration, type Duration, duration, type Instant, storedInstant } from "../time/time.ts";
import type { TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A single-use code that lets a session report in to one position. It has a
// stream of its own, whose id is the code's id. The stream records who issued
// it, for which position and until when; the code's text is computed from its
// id with the host's credential key, so neither the text nor a hash of it is
// stored. That a code has expired is a conclusion from its expiry, drawn when
// it is redeemed, not an event. Redeeming it is the control plane's decision,
// recorded once: a code is used up by its first report-in.

/** Who issued a code: a person the host identified, who must be an owner or admin of the position's topology. */
export type Issuer = Extract<Caller, { readonly kind: "person" }>;

export type EnrolmentCodeIssuedPayload = {
  readonly position: PositionId;
  /** The first instant at which the code is no longer accepted. */
  readonly expiresAt: Instant;
  readonly issuedBy: RecordedPerson;
};

/** Asserted by the person who issued the code: issuing is their act, which the control plane records. */
export type EnrolmentCodeIssued = NewEvent<"EnrolmentCodeIssued", 1, EnrolmentCodeIssuedPayload>;

export type EnrolmentCodeRedeemedPayload = {
  /** The position the code was issued for, repeated so what follows the redemption reads it from the event. */
  readonly position: PositionId;
};

/** Asserted by the control plane: accepting the code is its own decision about its own records. */
export type EnrolmentCodeRedeemed = NewEvent<"EnrolmentCodeRedeemed", 1, EnrolmentCodeRedeemedPayload>;
export type EnrolmentCodeEvent = EnrolmentCodeIssued | EnrolmentCodeRedeemed;

const storedPositionId = z.string().transform((input, context) => {
  const made = positionId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

const enrolmentCodeEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("EnrolmentCodeIssued"),
    v: z.literal(1),
    payload: z.strictObject({
      position: storedPositionId,
      expiresAt: storedInstant,
      issuedBy: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("person"), id: z.string().min(1) })]),
    }),
  }),
  z.strictObject({
    type: z.literal("EnrolmentCodeRedeemed"),
    v: z.literal(1),
    payload: z.strictObject({ position: storedPositionId }),
  }),
]);

/**
 * Each status carries only what exists in it: a code never issued has no
 * position. A redeemed code keeps what its issue recorded, so a later
 * report-in with it is told it was used, not that it is unknown.
 */
export type EnrolmentCodeState =
  | { readonly status: "absent" }
  | ({ readonly status: "issued" } & EnrolmentCodeIssuedPayload)
  | ({ readonly status: "redeemed" } & EnrolmentCodeIssuedPayload);

export type EnrolmentCodeError =
  /** The person issuing is neither an owner nor an admin of the topology the command names. */
  | { readonly code: "enrolment_code_not_owner" }
  /** A group position cannot be assigned by enrolment code. */
  | { readonly code: "position_in_group" }
  /** The position named was never created, or is not a position of the topology the command names. */
  | { readonly code: "position_unknown" }
  /** The position named is a position of the topology the command names that an apply retired: no session works as it again. */
  | { readonly code: "position_retired" }
  /** The position named is a position of the topology the command names that an apply removed while a session was bound to it: its session is handing over and no other session takes it, and once its drain ends it is retired, so none ever does. */
  | { readonly code: "position_draining" }
  /** The lifetime asked for is outside {@link ENROLMENT_CODE_LIFETIME_MIN} to {@link ENROLMENT_CODE_LIFETIME_MAX}. */
  | { readonly code: "enrolment_code_lifetime_out_of_range" };

/**
 * A refusal to issue as the code decides and stores it: the error, with the
 * id of the person who asked. The id is not secret, and lets a retry of the
 * command be checked against the issuer it carries, as a code issued is
 * through its event's issuer, so a refusal judged for one person is never
 * given to another.
 */
export type IssueRefusal = EnrolmentCodeError & { readonly issuer: string };

const refusedIssuer = z.string().refine(isPersonId, "not a person's id");

export const issueRefusal: z.ZodType<IssueRefusal> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("enrolment_code_not_owner"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("position_in_group"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("position_unknown"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("position_retired"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("position_draining"), issuer: refusedIssuer }),
  z.strictObject({ code: z.literal("enrolment_code_lifetime_out_of_range"), issuer: refusedIssuer }),
]);

/**
 * A presented code that is not one this workspace issued: a malformed text,
 * an unknown id or a wrong authentication code, alike, so a caller learns
 * nothing about which.
 */
export type EnrolmentCodeInvalid = { readonly code: "enrolment_code_invalid" };

/**
 * Why a presented code cannot be redeemed. A code that is both used and
 * expired is told it was used, and one whose position was retired and that
 * has expired is told its position was retired, since a new code would not
 * help.
 */
export type RedeemError =
  | EnrolmentCodeInvalid
  /** The code was redeemed before: it binds one session, once. */
  | { readonly code: "enrolment_code_used" }
  /** An apply retired the code's position after the code was issued: no session works as it again. */
  | { readonly code: "enrolment_code_position_retired" }
  /** An apply removed the code's position while a session was bound to it: its session is handing over and no other session takes it, and once its drain ends it is retired, so none ever does. */
  | { readonly code: "position_draining" }
  /** The call's time is at or past the code's expiry. */
  | { readonly code: "enrolment_code_expired" };

/**
 * A refusal as the code decides and stores it: the error, with the id of the
 * code refused. The id is not secret, and lets a retry of the command be
 * checked against the code it presents, as a successful outcome is through
 * its event's stream.
 */
export type RedeemRefusal = RedeemError & { readonly enrolmentCode: EnrolmentCodeId };

const refusedCode = z.string().transform((input, context) => {
  const made = enrolmentCodeId(input);
  if (made.ok) return made.value;
  context.issues.push({ code: "custom", input, message: made.error.code });
  return z.NEVER;
});

export const redeemRefusal: z.ZodType<RedeemRefusal> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("enrolment_code_invalid"), enrolmentCode: refusedCode }),
  z.strictObject({ code: z.literal("enrolment_code_used"), enrolmentCode: refusedCode }),
  z.strictObject({ code: z.literal("enrolment_code_position_retired"), enrolmentCode: refusedCode }),
  z.strictObject({ code: z.literal("position_draining"), enrolmentCode: refusedCode }),
  z.strictObject({ code: z.literal("enrolment_code_expired"), enrolmentCode: refusedCode }),
]);

/**
 * Redeem the code `code`, whose text the caller presented and the credential
 * key verified. Only report-in sends it. `position` is the one the code was
 * issued for, read before the command so its stream can be declared, and
 * absent for a code never issued: see `reportIn`.
 */
export type RedeemEnrolmentCode = Command & { readonly code: EnrolmentCodeId; readonly position?: PositionId };

/** How long a code lasts when the command does not say: one hour. */
export const ENROLMENT_CODE_LIFETIME_DEFAULT: Duration = minutes(60);
/** The shortest lifetime a command may ask for: one minute. */
export const ENROLMENT_CODE_LIFETIME_MIN: Duration = minutes(1);
/** The longest lifetime a command may ask for: seven days. */
export const ENROLMENT_CODE_LIFETIME_MAX: Duration = minutes(7 * 24 * 60);

/**
 * Issue a single-use code for `position`, a position of `topology`, lasting
 * `lifetime` from the call's time, or {@link ENROLMENT_CODE_LIFETIME_DEFAULT}
 * when absent. The code's text is returned once, by `issueEnrolmentCode`, and
 * again on a retry. The command names the topology so the handler can declare
 * the stream of its role bindings before anything is loaded: only an owner or admin
 * of the topology may issue a code for one of its positions.
 */
export type IssueEnrolmentCode = Command & {
  readonly topology: TopologyName;
  readonly position: PositionId;
  readonly lifetime?: Duration;
  readonly issuedBy: Issuer;
};

/** The command as handled: with the id of the code to issue, which names its stream before anything is loaded. */
export type IssueEnrolmentCodeAs = IssueEnrolmentCode & { readonly code: EnrolmentCodeId };

/** An issued code. Its text is a `Secret`: give it to the session that is to report in, and nowhere else. */
export type IssuedEnrolmentCode = {
  readonly id: EnrolmentCodeId;
  readonly position: PositionId;
  readonly expiresAt: Instant;
  readonly text: Secret<string>;
};

type Decision<E extends DomainError> = Result<readonly EnrolmentCodeEvent[], E>;

export class EnrolmentCode {
  static readonly streamKind: string = "enrolment-code";
  static readonly events: z.ZodType<EventBody<EnrolmentCodeEvent>> = enrolmentCodeEvents;

  readonly state: EnrolmentCodeState;

  private constructor(state: EnrolmentCodeState) {
    this.state = state;
  }

  static stream(id: EnrolmentCodeId): StreamRef {
    return { kind: EnrolmentCode.streamKind, id };
  }

  static fromEvents(events: readonly StoredEvent<EnrolmentCodeEvent>[]): EnrolmentCode {
    return events.reduce((code, event) => code.#evolve(event), new EnrolmentCode({ status: "absent" }));
  }

  /**
   * Issue this code for the position the command names, which `position` is,
   * loaded from its stream, with `bindings`, the role bindings of the topology
   * the command names. The issuer is judged first: one who is neither an owner nor an admin of
   * that topology is `enrolment_code_not_owner`, and learns nothing of the
   * position. An owner or admin is told `position_unknown` for a position never
   * created and for one of another topology alike, so an owner of one
   * topology learns nothing of another's positions.
   */
  issue(
    command: IssueEnrolmentCodeAs,
    { position, bindings }: { readonly position: Position; readonly bindings: RoleBindings },
    context: CallContext,
  ): Decision<IssueRefusal> {
    switch (this.state.status) {
      case "absent":
        break;
      case "issued":
      case "redeemed":
        // The id came from the call context, which gives a new one every call.
        throw new Error(`EnrolmentCode ${command.code} is already issued: the call context gave an id already in use`);
      default:
        return unreachable(this.state);
    }
    const issuer = command.issuedBy.id;
    if (!bindings.mayManage(issuer)) return err({ code: "enrolment_code_not_owner", issuer });
    switch (position.state.status) {
      case "absent":
        return err({ code: "position_unknown", issuer });
      case "created":
      case "bound":
        // A bound position takes a code too: its redemption replaces the session.
        if (position.state.topology !== command.topology) return err({ code: "position_unknown", issuer });
        if (position.state.origin.kind === "join") return err({ code: "position_in_group", issuer });
        break;
      case "retired":
        // Another topology's position is unknown whatever its state, so an owner learns nothing of it.
        if (position.state.topology !== command.topology) return err({ code: "position_unknown", issuer });
        return err({ code: "position_retired", issuer });
      // A code would bind a session in place of the one handing over. Another topology's draining position is
      // unknown first, as a retired one is, so an owner learns nothing of it.
      case "draining":
        if (position.state.topology !== command.topology) return err({ code: "position_unknown", issuer });
        return err({ code: "position_draining", issuer });
      default:
        return unreachable(position.state);
    }
    const lifetime = command.lifetime ?? ENROLMENT_CODE_LIFETIME_DEFAULT;
    if (lifetime < ENROLMENT_CODE_LIFETIME_MIN || lifetime > ENROLMENT_CODE_LIFETIME_MAX) {
      return err({ code: "enrolment_code_lifetime_out_of_range", issuer });
    }
    const payload: EnrolmentCodeIssuedPayload = {
      position: command.position,
      expiresAt: addDuration(context.now, lifetime),
      // Copied field by field: the event's schema is strict, and a key the
      // caller's object happened to carry would make the stream unloadable.
      issuedBy: { kind: "person", id: command.issuedBy.id },
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = EnrolmentCode.events.safeParse({ type: "EnrolmentCodeIssued", v: 1, payload });
    if (!readBack.success) {
      throw new Error(
        `IssueEnrolmentCode decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`,
      );
    }
    return ok([
      {
        type: "EnrolmentCodeIssued",
        v: 1,
        stream: EnrolmentCode.stream(command.code),
        assertedBy: { kind: "person", id: payload.issuedBy.id },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  /**
   * Redeem this code at the call's time, with `position`, the code's position
   * as it stands, loaded from the stream the command names. A code never
   * issued is `enrolment_code_invalid`, as a text that fails its check is. A
   * code already redeemed is `enrolment_code_used`, judged before the rest,
   * so a used code is never reported as merely expired. A code whose position
   * an apply retired since it was issued is `enrolment_code_position_retired`,
   * judged before its expiry, since a new code for that position cannot be
   * had, and one whose position drains is `position_draining`, judged there
   * too. A code whose expiry is at or before the call's time is
   * `enrolment_code_expired`.
   */
  redeem(
    command: RedeemEnrolmentCode,
    reading: { readonly position: Position | undefined },
    context: CallContext,
  ): Decision<RedeemRefusal> {
    const { position } = reading;
    switch (this.state.status) {
      case "absent":
        if (command.position !== undefined || position !== undefined) {
          throw new Error(`ReportIn names a position for code ${command.code}, which was never issued`);
        }
        return err({ code: "enrolment_code_invalid", enrolmentCode: command.code });
      case "redeemed":
        return err({ code: "enrolment_code_used", enrolmentCode: command.code });
      case "issued":
        break;
      default:
        return unreachable(this.state);
    }
    if (command.position !== this.state.position || position === undefined) {
      throw new Error(`ReportIn names another position than code ${command.code} was issued for`);
    }
    switch (position.state.status) {
      case "absent":
        throw new Error(`Code ${command.code} was issued for position ${this.state.position}, which is absent`);
      case "created":
      case "bound":
        break;
      // Refused here, not by the binding policy: a policy's refusal rolls the command back as a fault, and every
      // retry would meet the same fault.
      case "retired":
        return err({ code: "enrolment_code_position_retired", enrolmentCode: command.code });
      // Refused here for the same reason, and before the expiry as a retired position is: a new code would not
      // help, since the drain ends in retirement, when this code is refused as its position's retired.
      case "draining":
        return err({ code: "position_draining", enrolmentCode: command.code });
      default:
        return unreachable(position.state);
    }
    if (context.now >= this.state.expiresAt)
      return err({ code: "enrolment_code_expired", enrolmentCode: command.code });
    const payload: EnrolmentCodeRedeemedPayload = { position: this.state.position };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = EnrolmentCode.events.safeParse({ type: "EnrolmentCodeRedeemed", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`ReportIn decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "EnrolmentCodeRedeemed",
        v: 1,
        stream: EnrolmentCode.stream(command.code),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  // Never refuses an event: the decisions above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<EnrolmentCodeEvent>): EnrolmentCode {
    const at = `in enrolment-code/${event.stream.id} at stream version ${event.streamVersion}`;
    switch (event.type) {
      case "EnrolmentCodeIssued":
        if (this.state.status !== "absent") {
          throw new Error(`EnrolmentCodeIssued cannot follow a code that is ${this.state.status}, ${at}`);
        }
        return new EnrolmentCode({ status: "issued", ...event.payload });
      case "EnrolmentCodeRedeemed":
        if (this.state.status !== "issued") {
          throw new Error(`EnrolmentCodeRedeemed cannot follow a code that is ${this.state.status}, ${at}`);
        }
        if (event.payload.position !== this.state.position) {
          throw new Error(
            `EnrolmentCodeRedeemed names position ${event.payload.position}, but the code was issued for ${this.state.position}, ${at}`,
          );
        }
        return new EnrolmentCode({ ...this.state, status: "redeemed" });
      default:
        return unreachable(event);
    }
  }
}

function minutes(count: number): Duration {
  const made = duration(count * 60_000);
  if (!made.ok) throw new Error(`Not a duration: ${count} minutes`);
  return made.value;
}
