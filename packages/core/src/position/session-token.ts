import { CredentialKey, type SubjectReader } from "../credential/credential.ts";
import type { Host } from "../host/host.ts";
import { load } from "../model/model.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { Secret } from "../secret/secret.ts";
import { Position } from "./position.ts";

// A session token is what a bound session presents to act for its position.
// Like an enrolment code it is computed, never stored: the subject is the
// position's id, a dot and the generation of the binding, and the credential
// key signs it as a `session_token`, so an enrolment code is never read as a
// token. It is valid while its generation is the position's current one, so
// the next binding is what ends it.

/** What a session token speaks for: one binding of one position. */
export type SessionToken = { readonly position: PositionId; readonly generation: number };

/**
 * A presented token that does not speak for a bound session: a malformed
 * text, a wrong authentication code, an unknown position, or a generation
 * that is not the position's current one, alike, so a caller learns nothing
 * about which.
 */
export type SessionTokenInvalid = { readonly code: "session_token_invalid" };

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
 * The position and generation a presented session token speaks for, when its
 * authentication code is right under the host's credential key and its
 * generation is the one bound now. Anything else is `session_token_invalid`,
 * the same for every way it can be wrong: a token of an earlier binding is
 * refused once a later one replaces it.
 *
 * Throws when the host holds no usable credential key: a set-up fault is not
 * a wrong token.
 */
export async function authenticateSessionToken(
  host: SessionTokenHost,
  presented: Secret<string>,
): Promise<Result<SessionToken, SessionTokenInvalid>> {
  const key = await CredentialKey.fetch(host.secrets);
  const token = await key.verify({ kind: "session_token", text: presented, subject: sessionTokenSubject });
  if (!token.ok) return err({ code: "session_token_invalid" });
  const { model } = await host.storage.transaction((tx) => load(tx, Position, token.value.position));
  return model.admits(token.value.generation) ? ok(token.value) : err({ code: "session_token_invalid" });
}
