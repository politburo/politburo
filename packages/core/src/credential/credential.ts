import { err, ok, type Result } from "../result/result.ts";
import { Secret } from "../secret/secret.ts";
import type { Secrets } from "../secrets/secrets.ts";

// Credentials the core issues to agents, enrolment codes, session tokens and
// mailbox tokens, are computed, not stored: a credential is a subject and a message
// authentication code over it, under a key the host holds outside storage. A
// retry can then give the same credential again, and no table holds a
// credential or a hash of one, so a copy of the database reveals none.
// Changing the key ends every credential at once.

/** The name the core asks the host's secrets for. The host gives each workspace its own key under it. */
export const CREDENTIAL_KEY_NAME = "credential_key";

/** The shortest key accepted, in bytes of its UTF-8 text: 256 bits, the size of an HMAC-SHA-256 code. */
export const CREDENTIAL_KEY_MIN_BYTES = 32;

/**
 * What a credential is for. The code covers it as well as the subject, so a
 * credential of one kind is never accepted as another. Each kind reads its
 * subject in its own way, so the kind is not in the text.
 */
export type CredentialKind = "enrolment_code" | "role_invite" | "standing_invite" | "session_token" | "mailbox_token";

/** One error for every way a presented credential can be wrong, so a caller learns nothing about which. */
export type CredentialInvalid = { readonly code: "credential_invalid" };

/**
 * How a kind reads the subject of a presented credential: an enrolment code's
 * is its id, a session token's the position's id and the generation, a
 * mailbox token's those and the last instant it is valid. It must
 * accept exactly one text for each value, so that one credential has one text.
 */
export type SubjectReader<T> = (subject: string) => Result<T, { readonly code: string }>;

// The subject, a dot, and the code in lowercase hex. The code is what follows
// the last dot, so a subject may hold dots of its own, as a session token's
// does, and lowercase alone makes one text per credential. The reader and
// `verify` would refuse a wrong subject or a code of another length anyway;
// the shape says what a credential looks like.
const SHAPE = /^(?<subject>.*)\.(?<code>[0-9a-f]{64})$/;

/**
 * The subject a presented text claims, read by shape alone and not checked:
 * what precedes the code, or absent when the text does not have a
 * credential's shape. Only for what may be known of a credential before it
 * is verified, such as the id an enrolment code names, which is not secret,
 * or which check a text is for; never for deciding anything a caller may do.
 * Once the text has passed `verify`, what it claims is what the code covers,
 * since each kind's reader accepts one text per value.
 */
export function claimedSubject(presented: Secret<string>): string | undefined {
  return SHAPE.exec(presented.reveal())?.groups?.subject;
}

// Not `CryptoKey`: Node's types, which the tests compile the core with,
// declare no global of that name, though they type `crypto.subtle` as the web does.
type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/**
 * The key credentials are signed and checked with, fetched from the host for
 * one call. Nothing keeps it between calls.
 */
export class CredentialKey {
  readonly #key: HmacKey;

  private constructor(key: HmacKey) {
    this.#key = key;
  }

  /**
   * Fetches the key named {@link CREDENTIAL_KEY_NAME}: its text, as UTF-8,
   * is the HMAC-SHA-256 key.
   *
   * Throws when the host holds no secret by that name, or one shorter than
   * {@link CREDENTIAL_KEY_MIN_BYTES}. Both are faults in the host's set-up,
   * which no caller can mend, as a runner that cannot start a program is.
   * Fetch the key before anything is stored, so a fault leaves nothing behind.
   */
  static async fetch(secrets: Secrets): Promise<CredentialKey> {
    const secret = await secrets.get(CREDENTIAL_KEY_NAME);
    if (!secret.ok) {
      throw new Error(`The host holds no secret named ${CREDENTIAL_KEY_NAME}: credentials cannot be issued or checked`);
    }
    const bytes = new TextEncoder().encode(secret.value.reveal());
    if (bytes.length < CREDENTIAL_KEY_MIN_BYTES) {
      throw new Error(
        `The secret ${CREDENTIAL_KEY_NAME} is ${bytes.length} bytes; a credential key needs ${CREDENTIAL_KEY_MIN_BYTES} or more`,
      );
    }
    const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    return new CredentialKey(key);
  }

  /**
   * The credential of one kind for one subject: the subject, a dot and the
   * code. The same every time for the same key. The subject is written as the
   * kind's {@link SubjectReader} reads it.
   */
  async sign(kind: CredentialKind, subject: string): Promise<Secret<string>> {
    const code = await crypto.subtle.sign("HMAC", this.#key, signed(kind, subject));
    return new Secret(`${subject}.${hex(new Uint8Array(code))}`);
  }

  /**
   * The subject a presented credential of one kind carries, read by the
   * kind's reader, when its code is the one this key gives that kind and
   * subject. Anything else is `credential_invalid`: a text of the wrong shape,
   * a subject the reader refuses, a code made with another key or for another
   * kind. Whether the subject names something that exists is the caller's to
   * check.
   *
   * The codes are compared by `crypto.subtle.verify`, so the core never
   * compares secrets itself.
   */
  async verify<T>(presented: {
    readonly kind: CredentialKind;
    readonly text: Secret<string>;
    readonly subject: SubjectReader<T>;
  }): Promise<Result<T, CredentialInvalid>> {
    const shape = SHAPE.exec(presented.text.reveal());
    const subject = shape?.groups?.subject;
    const code = shape?.groups?.code;
    if (subject === undefined || code === undefined) return err({ code: "credential_invalid" });
    const read = presented.subject(subject);
    if (!read.ok) return err({ code: "credential_invalid" });
    // The text as presented is what is checked, and the reader accepts one
    // text per value, so the value returned is the one the code covers.
    const valid = await crypto.subtle.verify("HMAC", this.#key, bytesOf(code), signed(presented.kind, subject));
    return valid ? ok(read.value) : err({ code: "credential_invalid" });
  }
}

// The kind and the subject with a colon between: a kind holds no colon, so
// the first colon ends it and no other pair gives the same bytes.
function signed(kind: CredentialKind, subject: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${kind}:${subject}`);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Only for a code SHAPE accepted: an even number of hex digits.
function bytesOf(hexText: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hexText.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hexText.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
