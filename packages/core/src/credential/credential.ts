import type { Id, IdConstructor } from "../id/id.ts";
import { err, ok, type Result } from "../result/result.ts";
import { Secret } from "../secret/secret.ts";
import type { Secrets } from "../secrets/secrets.ts";

// Credentials the core issues to agents, such as enrolment codes, are
// computed, not stored: a credential is an id and a message authentication
// code over it, under a key the host holds outside storage. A retry can then
// give the same credential again, and no table holds a credential or a hash
// of one, so a copy of the database reveals none. Changing the key ends every
// credential at once.

/** The name the core asks the host's secrets for. The host gives each workspace its own key under it. */
export const CREDENTIAL_KEY_NAME = "credential_key";

/** The shortest key accepted, in bytes of its UTF-8 text: 256 bits, the size of an HMAC-SHA-256 code. */
export const CREDENTIAL_KEY_MIN_BYTES = 32;

/**
 * What a credential is for. The code covers it as well as the id, so a
 * credential of one kind is never accepted as another. Each kind's ids come
 * from its own stream, so the kind is not in the text.
 */
export type CredentialKind = "enrolment_code";

/** One error for every way a presented credential can be wrong, so a caller learns nothing about which. */
export type CredentialInvalid = { readonly code: "credential_invalid" };

// The id, a dot, and the code in lowercase hex. An id has no dot, so the dot
// is the only one, and lowercase alone makes one text per credential. The id
// constructor and `verify` would refuse a dot in the id or a code of another
// length anyway; the shape says what a credential looks like.
const SHAPE = /^(?<id>[^.]*)\.(?<code>[0-9a-f]{64})$/;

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

  /** The credential of one kind for one id: the id, a dot and the code. The same every time for the same key. */
  async sign(kind: CredentialKind, id: string): Promise<Secret<string>> {
    const code = await crypto.subtle.sign("HMAC", this.#key, signed(kind, id));
    return new Secret(`${id}.${hex(new Uint8Array(code))}`);
  }

  /**
   * The id a presented credential of one kind carries, when its code is the
   * one this key gives that kind and id. Anything else is
   * `credential_invalid`: a text of the wrong shape, an id the constructor
   * refuses, a code made with another key or for another kind. Whether the id
   * names something that exists is the caller's to check.
   *
   * The codes are compared by `crypto.subtle.verify`, so the core never
   * compares secrets itself.
   */
  async verify<Kind extends string>(presented: {
    readonly kind: CredentialKind;
    readonly text: Secret<string>;
    readonly id: IdConstructor<Kind>;
  }): Promise<Result<Id<Kind>, CredentialInvalid>> {
    const shape = SHAPE.exec(presented.text.reveal());
    const id = presented.id(shape?.groups?.id ?? "");
    const code = shape?.groups?.code;
    if (code === undefined || !id.ok) return err({ code: "credential_invalid" });
    const valid = await crypto.subtle.verify("HMAC", this.#key, bytesOf(code), signed(presented.kind, id.value));
    return valid ? ok(id.value) : err({ code: "credential_invalid" });
  }
}

// The kind and the id with a colon between: neither a kind nor an id holds
// one, so no other pair gives the same bytes.
function signed(kind: CredentialKind, id: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${kind}:${id}`);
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
