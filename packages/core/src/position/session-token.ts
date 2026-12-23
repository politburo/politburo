import { CredentialKey, type SubjectReader } from "../credential/credential.ts";
import type { Host } from "../host/host.ts";
import { load } from "../model/model.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { Position, type SessionStanding } from "./position.ts";

// A session token is what a bound session presents to act for its position.
// Like an enrolment code it is computed, never stored: the subject is the
// position's id, a dot and the generation of the binding, and the credential
// key signs it as a `session_token`, so an enrolment code is never read as a
// token. It is valid while its generation is the position's current one, so
// the next binding is what ends it, and a token of a replaced binding is told
// so.

/** What a session token speaks for: one binding of one position. */
export type SessionToken = { readonly position: PositionId; readonly generation: number };

/**
 * The caller a session token makes: the position, with the generation of the
 * binding the token proved. It is the position caller every operation
 * accepts, as a sender, a mailbox's owner or an acker.
 */
export type SessionCaller = {
  readonly kind: "position";
  readonly position: PositionId;
  readonly generation: number;
};

/**
 * A presented token that does not speak for a session: a malformed text, a
 * wrong authentication code, an unknown position, a position never bound, or
 * a generation it has not bound, alike, so a caller learns nothing about
 * which.
 */
export type SessionTokenInvalid = { readonly code: "session_token_invalid" };

/**
 * A token whose authentication code is right but whose generation a later
 * binding replaced. Only the key could make such a token, and it was given to
 * the session that held the position, so telling it apart tells a forger
 * nothing; it tells that session to stop.
 */
export type SessionReplaced = { readonly code: "session_replaced" };

/**
 * The position the session's token speaks for is retired: an apply no
 * longer holds its key, so no session works as it again, and the session
 * stops. Judged after the token checked, from the position's state, by the
 * operations a session calls for its own position. None meets it today,
 * since only a position that never had a session is retired; once step 8 of
 * package 13 retires a drained one, a retirement can come between the
 * token's check and the operation, as a binding can.
 */
export type SessionPositionRetired = { readonly code: "session_position_retired" };

export type SessionTokenError = SessionTokenInvalid | SessionReplaced;

/** What authenticating a token needs of the host: its storage, and the secrets that hold the credential key. */
export type SessionTokenHost = Pick<Host, "storage" | "secrets">;

// The generation in decimal with no leading zero, so each token has one text.
const SUBJECT = /^(?<position>[^.]*)\.(?<generation>[1-9][0-9]*)$/;

/** Reads a token's subject, the position's id, a dot and the generation, refusing any other text. */
export const sessionTokenSubject: SubjectReader<SessionToken> = (subject) => {
  const parts = SUBJECT.exec(subject);
  const position = positionId(parts?.groups?.position ?? "");
  const generation = Number(parts?.groups?.generation);
  if (!position.ok) return position;
  if (!Number.isSafeInteger(generation)) return err({ code: "generation_out_of_range" });
  return ok({ position: position.value, generation });
};

/** The token for one binding, under the host's credential key. The same every time for the same key. */
export function signSessionToken(key: CredentialKey, token: SessionToken): Promise<Secret<string>> {
  return key.sign("session_token", `${token.position}.${token.generation}`);
}

/**
 * The caller a presented session token makes, when its authentication code
 * is right under the host's credential key and its generation is the one
 * bound now. A token whose code is right but whose generation a later binding
 * replaced is `session_replaced`. Anything else is `session_token_invalid`,
 * the same for every way it can be wrong.
 *
 * This is the one place a session token becomes a caller.
 *
 * Throws when the host holds no usable credential key: a set-up fault is not
 * a wrong token.
 */
export async function authenticateSessionToken(
  host: SessionTokenHost,
  presented: Secret<string>,
): Promise<Result<SessionCaller, SessionTokenError>> {
  const key = await CredentialKey.fetch(host.secrets);
  const token = await key.verify({ kind: "session_token", text: presented, subject: sessionTokenSubject });
  if (!token.ok) return err({ code: "session_token_invalid" });
  const { position, generation } = token.value;
  const standing = await standingOf(host, token.value);
  switch (standing) {
    case "current":
      return ok({ kind: "position", position, generation });
    case "replaced":
      return err({ code: "session_replaced" });
    case "unbound":
      return err({ code: "session_token_invalid" });
    default:
      return unreachable(standing);
  }
}

/** Where the session a checked token names stands, read from its position's stream in a transaction of its own. */
export async function standingOf(host: Pick<Host, "storage">, session: SessionToken): Promise<SessionStanding> {
  const { model } = await host.storage.transaction((tx) => load(tx, Position, session.position));
  return model.standing(session.generation);
}
