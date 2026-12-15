import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";
import type { Caller } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import type { Position } from "../position/position.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import { addDuration, type Duration, duration, type Instant, instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A single-use code that lets a session report in to one position. It has a
// stream of its own, whose id is the code's id. The stream records who issued
// it, for which position and until when; the code's text is computed from its
// id with the host's credential key, so neither the text nor a hash of it is
// stored. That a code has expired is a conclusion from its expiry, drawn when
// it is redeemed, not an event.

/** An enrolment code's id: the stream's id, and the part of the code's text before the dot. */
export type EnrolmentCodeId = Id<"EnrolmentCodeId">;
export const enrolmentCodeId: IdConstructor<"EnrolmentCodeId"> = idConstructor("EnrolmentCodeId");

/** Who issued a code: a person the host identified. Who may is for the authority check and the operations layer. */
export type Issuer = Extract<Caller, { readonly kind: "person" }>;

export type EnrolmentCodeIssuedPayload = {
  readonly position: PositionId;
  /** The first instant at which the code is no longer accepted. */
  readonly expiresAt: Instant;
  readonly issuedBy: Issuer;
};

/** Asserted by the person who issued the code: issuing is their act, which the control plane records. */
export type EnrolmentCodeIssued = NewEvent<"EnrolmentCodeIssued", 1, EnrolmentCodeIssuedPayload>;
export type EnrolmentCodeEvent = EnrolmentCodeIssued;

const enrolmentCodeEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("EnrolmentCodeIssued"),
    v: z.literal(1),
    payload: z.strictObject({
      position: z.string().transform((input, context) => {
        const made = positionId(input);
        if (made.ok) return made.value;
        context.issues.push({ code: "custom", input, message: made.error.code });
        return z.NEVER;
      }),
      expiresAt: z.number().transform((input, context) => {
        const made = instant(input);
        if (made.ok) return made.value;
        context.issues.push({ code: "custom", input, message: made.error.code });
        return z.NEVER;
      }),
      issuedBy: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("person"), id: z.string().min(1) })]),
    }),
  }),
]);

/** Each status carries only what exists in it: a code never issued has no position. */
export type EnrolmentCodeState =
  | { readonly status: "absent" }
  | ({ readonly status: "issued" } & EnrolmentCodeIssuedPayload);

export type EnrolmentCodeError =
  /** The position named was never created. */
  | { readonly code: "position_unknown" }
  /** The lifetime asked for is outside {@link ENROLMENT_CODE_LIFETIME_MIN} to {@link ENROLMENT_CODE_LIFETIME_MAX}. */
  | { readonly code: "enrolment_code_lifetime_out_of_range" };

export const enrolmentCodeError: z.ZodType<EnrolmentCodeError> = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("position_unknown") }),
  z.strictObject({ code: z.literal("enrolment_code_lifetime_out_of_range") }),
]);

/**
 * A presented code that is not one this workspace issued: a malformed text,
 * an unknown id or a wrong authentication code, alike, so a caller learns
 * nothing about which.
 */
export type EnrolmentCodeInvalid = { readonly code: "enrolment_code_invalid" };

/** How long a code lasts when the command does not say: one hour. */
export const ENROLMENT_CODE_LIFETIME_DEFAULT: Duration = minutes(60);
/** The shortest lifetime a command may ask for: one minute. */
export const ENROLMENT_CODE_LIFETIME_MIN: Duration = minutes(1);
/** The longest lifetime a command may ask for: seven days. */
export const ENROLMENT_CODE_LIFETIME_MAX: Duration = minutes(7 * 24 * 60);

/**
 * Issue a single-use code for `position`, lasting `lifetime` from the call's
 * time, or {@link ENROLMENT_CODE_LIFETIME_DEFAULT} when absent. The code's
 * text is returned once, by `issueEnrolmentCode`, and again on a retry.
 */
export type IssueEnrolmentCode = Command & {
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

type Decision = Result<readonly EnrolmentCodeEvent[], EnrolmentCodeError>;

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

  /** Issue this code for the position the command names, which `position` is, loaded from its stream. */
  issue(command: IssueEnrolmentCodeAs, position: Position, context: CallContext): Decision {
    switch (this.state.status) {
      case "absent":
        break;
      case "issued":
        // The id came from the call context, which gives a new one every call.
        throw new Error(`EnrolmentCode ${command.code} is already issued: the call context gave an id already in use`);
      default:
        return unreachable(this.state);
    }
    switch (position.state.status) {
      case "absent":
        return err({ code: "position_unknown" });
      case "created":
        break;
      default:
        return unreachable(position.state);
    }
    const lifetime = command.lifetime ?? ENROLMENT_CODE_LIFETIME_DEFAULT;
    if (lifetime < ENROLMENT_CODE_LIFETIME_MIN || lifetime > ENROLMENT_CODE_LIFETIME_MAX) {
      return err({ code: "enrolment_code_lifetime_out_of_range" });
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

  // Never refuses an event: the decision above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<EnrolmentCodeEvent>): EnrolmentCode {
    switch (event.type) {
      case "EnrolmentCodeIssued":
        if (this.state.status !== "absent") {
          throw new Error(
            `EnrolmentCodeIssued cannot follow a code that is ${this.state.status}, in enrolment-code/${event.stream.id} at stream version ${event.streamVersion}`,
          );
        }
        return new EnrolmentCode({ status: "issued", ...event.payload });
      default:
        return unreachable(event.type);
    }
  }
}

function minutes(count: number): Duration {
  const made = duration(count * 60_000);
  if (!made.ok) throw new Error(`Not a duration: ${count} minutes`);
  return made.value;
}
