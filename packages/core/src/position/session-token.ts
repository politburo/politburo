import { CredentialKey, type SubjectReader } from "../credential/credential.ts";
import type { Host } from "../host/host.ts";
import { load } from "../model/model.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import type { Instant } from "../time/time.ts";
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
 * operations a session calls for its own position, and by both token
 * checks for the last session of a position whose drain ended, the one way a
 * position that had a session retires: that session stops by state, at its
 * next call (#258). A retirement can also come between the token's check and
 * the operation, as a binding can.
 */
export type SessionPositionRetired = { readonly code: "session_position_retired" };

/**
 * The session's position is draining: an apply no longer holds its key while
 * the session is bound to it, and the route is not one a draining session may
 * call. Judged by the caller rule after the token checked, from the position's
 * state the check read, so the route's operation never runs. The session stays
 * current, so it is no stop: it may still hand over (23 Dec 2026, #257).
 */
export type SessionPositionDraining = { readonly code: "position_draining" };

export type SessionTokenError = SessionTokenInvalid | SessionReplaced | SessionPositionRetired;

/**
 * A session token that checked: the caller it makes, and whether its position
 * drains, which narrows what the caller rule lets it call. A drain whose apply
 * gave a limit carries its last instant, `drainEndsBy`, so the caller rule
 * can expire a drain whose time ran out before the call (#297).
 */
export type CheckedSession = { readonly caller: SessionCaller } & HeldNow;

/** A session that holds its position now: bound, or draining with the limit its apply gave, if any. */
export type HeldNow = { readonly hold: "bound" } | { readonly hold: "draining"; readonly drainEndsBy?: Instant };

/**
 * Where a checked token's session stands: `bound` while it holds its
 * position, `draining` while it holds a position that drains, with the
 * drain's limit, and `replaced`, `retired` or `unbound` as
 * {@link Position.standing} says.
 */
export type Held = HeldNow | { readonly hold: "replaced" | "retired" | "unbound" };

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
 * replaced is `session_replaced`, and one of a position whose drain ended,
 * the last generation it bound, is `session_position_retired`. Anything else
 * is `session_token_invalid`, the same for every way it can be wrong.
 *
 * Throws when the host holds no usable credential key: a set-up fault is not
 * a wrong token.
 */
export async function authenticateSessionToken(
  host: SessionTokenHost,
  presented: Secret<string>,
): Promise<Result<SessionCaller, SessionTokenError>> {
  const checked = await checkSessionToken(host, presented);
  return checked.ok ? ok(checked.value.caller) : checked;
}

/**
 * {@link authenticateSessionToken}, with whether the session's position
 * drains, read from the same load of its stream, so a caller rule judges the
 * drain of the very state the token was checked against.
 *
 * This is the one place a session token becomes a caller.
 */
export async function checkSessionToken(
  host: SessionTokenHost,
  presented: Secret<string>,
): Promise<Result<CheckedSession, SessionTokenError>> {
  const key = await CredentialKey.fetch(host.secrets);
  const token = await key.verify({ kind: "session_token", text: presented, subject: sessionTokenSubject });
  if (!token.ok) return err({ code: "session_token_invalid" });
  const { position, generation } = token.value;
  const held = await holdOf(host, token.value);
  switch (held.hold) {
    case "bound":
    case "draining":
      return ok({ caller: { kind: "position", position, generation }, ...held });
    case "replaced":
      return err({ code: "session_replaced" });
    // The last session of a position whose drain ended stops by the state its
    // token names, not by any hour: its position is retired (#258).
    case "retired":
      return err({ code: "session_position_retired" });
    case "unbound":
      return err({ code: "session_token_invalid" });
    default:
      return unreachable(held);
  }
}

/**
 * Where the session a checked token names stands, and whether its position
 * drains and until when, read from its position's stream in a transaction of
 * its own.
 */
export async function holdOf(host: Pick<Host, "storage">, session: SessionToken): Promise<Held> {
  const { model } = await host.storage.transaction((tx) => load(tx, Position, session.position));
  const standing = model.standing(session.generation);
  switch (standing) {
    case "current": {
      const { state } = model;
      if (state.status !== "draining") return { hold: "bound" };
      return state.drainEndsBy === undefined
        ? { hold: "draining" }
        : { hold: "draining", drainEndsBy: state.drainEndsBy };
    }
    case "replaced":
    case "retired":
    case "unbound":
      return { hold: standing };
    default:
      return unreachable(standing);
  }
}

/** Where the session a checked token names stands, read from its position's stream in a transaction of its own. */
export async function standingOf(host: Pick<Host, "storage">, session: SessionToken): Promise<SessionStanding> {
  const { model } = await host.storage.transaction((tx) => load(tx, Position, session.position));
  return model.standing(session.generation);
}
