import { CredentialKey, type SubjectReader } from "../credential/credential.ts";
import type { Host } from "../host/host.ts";
import type { MailboxTokenCaller } from "../mailbox-caller/mailbox-caller.ts";
import {
  authenticateSessionToken,
  type CheckedSession,
  holdOf,
  type SessionPositionRetired,
  type SessionReplaced,
  type SessionToken,
  type SessionTokenError,
} from "../position/session-token.ts";
import { positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import { addDuration, type Duration, duration, type Instant, instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// A mailbox token is what a session's listener presents to receive its
// position's mail. It is computed like the other credentials, never stored:
// the subject is the position's id, the generation of the binding and the
// last instant the token is valid, signed as a `mailbox_token`, so it is never
// read as a session token or a code. It is good for receive alone, lasts an
// hour, and stops with the binding, as the session token does. A person has
// none: a person reads under their own identity.

/** How long a mailbox token lasts: an hour, which covers a monitor's 30 minutes with room to re-arm. */
export const MAILBOX_TOKEN_LIFETIME: Duration = fixed(duration(3_600_000));

/** A mailbox token as it is given: its text, and the last instant it is accepted. */
export type MailboxToken = {
  /** Give it to the session's listener, and nowhere else. */
  readonly text: Secret<string>;
  /** The last instant the token is accepted: one {@link MAILBOX_TOKEN_LIFETIME} after it was issued. */
  readonly validUntil: Instant;
};

/**
 * A presented mailbox token that does not speak for a listener: a malformed
 * text, a wrong authentication code, a token of another kind, an unknown or
 * unbound position, a generation not bound, or a token past its last valid
 * instant, alike, so a caller learns nothing about which.
 */
export type MailboxTokenInvalid = { readonly code: "mailbox_token_invalid" };

export type MailboxTokenError = MailboxTokenInvalid | SessionReplaced | SessionPositionRetired;

/** What issuing or checking a mailbox token needs of the host: its storage, and the secrets that hold the credential key. */
export type MailboxTokenHost = Pick<Host, "storage" | "secrets">;

/** What a mailbox token speaks for: one binding of one position, until an instant. */
type MailboxTokenSubject = SessionToken & { readonly validUntil: Instant };

// The generation as a session token writes it, then the instant in decimal
// with no leading zero and no plus sign, so each token has one text.
const SUBJECT = /^(?<position>[^.]*)\.(?<generation>[1-9][0-9]*)\.(?<validUntil>0|-?[1-9][0-9]*)$/;

/** Reads a mailbox token's subject: the position's id, the generation and the last valid instant, dot-separated. */
export const mailboxTokenSubject: SubjectReader<MailboxTokenSubject> = (subject) => {
  const parts = SUBJECT.exec(subject);
  const position = positionId(parts?.groups?.position ?? "");
  const generation = Number(parts?.groups?.generation);
  const validUntil = instant(Number(parts?.groups?.validUntil));
  if (!position.ok) return position;
  if (!Number.isSafeInteger(generation)) return err({ code: "generation_out_of_range" });
  if (!validUntil.ok) return validUntil;
  return ok({ position: position.value, generation, validUntil: validUntil.value });
};

/**
 * The mailbox token for one binding, issued at `now`: valid until one
 * {@link MAILBOX_TOKEN_LIFETIME} after it. The same for the same key, binding
 * and time.
 */
export async function signMailboxToken(
  key: CredentialKey,
  issued: { readonly session: SessionToken; readonly now: Instant },
): Promise<MailboxToken> {
  const { session, now } = issued;
  const validUntil = addDuration(now, MAILBOX_TOKEN_LIFETIME);
  const text = await key.sign("mailbox_token", `${session.position}.${session.generation}.${validUntil}`);
  return { text, validUntil };
}

/**
 * Issues a new mailbox token to the session a presented session token speaks
 * for, as its listener re-arms: valid from `now` for an hour. The session
 * token is checked as {@link authenticateSessionToken} checks it, so a
 * replaced session is `session_replaced`, the last session of a position
 * whose drain ended `session_position_retired`, and every other wrong token
 * `session_token_invalid`. Nothing is stored.
 *
 * Throws when the host holds no usable credential key.
 */
export async function issueMailboxToken(
  host: MailboxTokenHost,
  call: { readonly sessionToken: Secret<string>; readonly now: Instant },
): Promise<Result<MailboxToken, SessionTokenError>> {
  const caller = await authenticateSessionToken(host, call.sessionToken);
  if (!caller.ok) return caller;
  return ok(await mailboxTokenFor(host, { session: caller.value, now: call.now }));
}

/**
 * The mailbox token for a session whose session token was already checked,
 * issued at `now`, as {@link issueMailboxToken} gives it. For a caller that
 * checked the token itself, as the HTTP boundary's caller rule does, so a
 * request's token is checked once. Nothing is stored.
 *
 * Throws when the host holds no usable credential key.
 */
export async function mailboxTokenFor(
  host: Pick<Host, "secrets">,
  issued: { readonly session: SessionToken; readonly now: Instant },
): Promise<MailboxToken> {
  const key = await CredentialKey.fetch(host.secrets);
  return signMailboxToken(key, issued);
}

/**
 * The listener a presented mailbox token makes, when its authentication code
 * is right under the host's credential key, `now` is not past its last valid
 * instant, and its generation is the one bound now. A token past its last
 * valid instant is refused whatever its generation. One whose code is right,
 * still valid, but whose generation a later binding replaced is
 * `session_replaced`, and the last session of a position whose drain ended
 * is `session_position_retired`. Anything else is `mailbox_token_invalid`.
 *
 * The caller it makes is one only receive accepts. A draining session's
 * listener is accepted too: receive is a call the drain allows, and the token
 * is good for nothing else, so the token needs no narrowing of its own.
 *
 * The check admits one call. Over HTTP each ask of a held receive is the
 * request served again, so the token is checked at every ask. The wait the
 * boundary gives a listener ends by the token's last valid instant, so a
 * hold does not outlast the token; an ask the host makes past that instant,
 * as a notice that came just before it can cause, is refused as
 * `mailbox_token_invalid`, and the listener re-arms. A replaced session is
 * refused at the next ask.
 *
 * Throws when the host holds no usable credential key.
 */
export async function checkMailboxToken(
  host: MailboxTokenHost,
  call: { readonly token: Secret<string>; readonly now: Instant },
): Promise<Result<MailboxTokenCaller, MailboxTokenError>> {
  const checked = await checkListenerToken(host, call);
  return checked.ok ? ok(checked.value.caller) : checked;
}

/**
 * A mailbox token that checked: the listener it makes, and whether its
 * position drains, as {@link CheckedSession} says of a session token.
 */
export type CheckedListener = { readonly caller: MailboxTokenCaller; readonly hold: CheckedSession["hold"] };

/**
 * {@link checkMailboxToken}, with whether the listener's position drains,
 * read from the same load of its stream, for the caller rule that judges a
 * drain.
 *
 * This is the one place a mailbox token becomes a caller.
 */
export async function checkListenerToken(
  host: MailboxTokenHost,
  call: { readonly token: Secret<string>; readonly now: Instant },
): Promise<Result<CheckedListener, MailboxTokenError>> {
  const key = await CredentialKey.fetch(host.secrets);
  const token = await key.verify({ kind: "mailbox_token", text: call.token, subject: mailboxTokenSubject });
  if (!token.ok) return err({ code: "mailbox_token_invalid" });
  const { position, generation, validUntil } = token.value;
  // An expired token is no token: the session learns of its replacement at
  // its next call with its session token, which does not expire.
  if (call.now > validUntil) return err({ code: "mailbox_token_invalid" });
  const hold = await holdOf(host, token.value);
  switch (hold) {
    case "bound":
    case "draining":
      return ok({ caller: { kind: "mailbox_token", position, generation }, hold });
    case "replaced":
      return err({ code: "session_replaced" });
    // As the session token's check: the last session of a drain that ended stops by state.
    case "retired":
      return err({ code: "session_position_retired" });
    case "unbound":
      return err({ code: "mailbox_token_invalid" });
    default:
      return unreachable(hold);
  }
}

function fixed<T>(made: Result<T, { readonly code: string }>): T {
  if (!made.ok) throw new Error(`A constant does not parse: ${made.error.code}`);
  return made.value;
}
