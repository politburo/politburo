import { Secret } from "@politburo/core";
import { DEPLOYMENT_SECRET_MIN_BYTES } from "../workspace-secrets/workspace-secrets.ts";

/**
 * What a person token begins with, so it says what it is, as an invite does
 * (#420). An invite begins `pb` and a number, so the two never read as one.
 */
export const PERSON_TOKEN_PREFIX = "pbp1";

/** What a person token names: a person the directory holds, at one generation. */
export type PersonTokenSubject = { readonly person: string; readonly generation: number };

/**
 * The message the token key is derived with. It holds spaces, which no
 * workspace id can, so the key is never one of the workspaces' credential
 * keys, which are derived from the same secret with the workspace id.
 */
export const PERSON_TOKEN_KEY_MESSAGE = "politburo person token key";

// The prefix, the person's id, the generation and the code. An id the
// directory makes holds no dot, so the dots split the text one way; the
// generation is written without leading zeros and the code in lowercase hex,
// so each subject has one text.
const SHAPE = /^pbp1\.(?<person>[a-z0-9-]{1,64})\.(?<generation>[1-9][0-9]{0,15})\.(?<code>[0-9a-f]{64})$/;

// The subject as `sign` writes it, held to the same rules as the shape.
const SUBJECT = /^[a-z0-9-]{1,64}\.[1-9][0-9]{0,15}$/;

type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/**
 * The key person tokens are signed and checked with: HMAC-SHA-256 under a key
 * derived from `DEPLOYMENT_SECRET`, made again for each request, so nothing
 * holds it and no table holds a token or a hash of one. Changing the
 * deployment secret ends every person token, as it ends every session's.
 */
export class PersonTokenKey {
  readonly #key: HmacKey;

  private constructor(key: HmacKey) {
    this.#key = key;
  }

  /**
   * The key for a deployment secret. Throws when the secret is shorter than
   * {@link DEPLOYMENT_SECRET_MIN_BYTES}, a fault in the deployment's set-up,
   * as a workspace's credential key does.
   */
  static async derive(deploymentSecret: Secret<string>): Promise<PersonTokenKey> {
    const bytes = new TextEncoder().encode(deploymentSecret.reveal());
    if (bytes.length < DEPLOYMENT_SECRET_MIN_BYTES) {
      throw new Error(
        `DEPLOYMENT_SECRET is ${bytes.length} bytes; a person token key is derived only from ${DEPLOYMENT_SECRET_MIN_BYTES} or more`,
      );
    }
    const secret = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const derived = await crypto.subtle.sign("HMAC", secret, new TextEncoder().encode(PERSON_TOKEN_KEY_MESSAGE));
    const key = await crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    return new PersonTokenKey(key);
  }

  /**
   * The token for a person at a generation: the same every time for the same
   * key. Throws for a subject no token can name, an id the directory never
   * makes or a generation that is not one, since `verify` would refuse it.
   */
  async sign(subject: PersonTokenSubject): Promise<Secret<string>> {
    const signed = subjectText(subject);
    if (!SUBJECT.test(signed) || !Number.isSafeInteger(subject.generation)) {
      throw new Error("A person token is signed only for an id the directory makes and a generation from 1");
    }
    const code = await crypto.subtle.sign("HMAC", this.#key, new TextEncoder().encode(signed));
    return new Secret(`${PERSON_TOKEN_PREFIX}.${signed}.${hex(new Uint8Array(code))}`);
  }

  /**
   * The person and generation a presented token names, when its code is the
   * one this key gives them; absent for anything else. Whether that person
   * exists, and still at that generation, is the directory's to say.
   *
   * The code is checked by `crypto.subtle.verify`, as the core checks its own
   * credentials, so the time taken says nothing of how much of a guess was right.
   */
  async verify(presented: Secret<string>): Promise<PersonTokenSubject | undefined> {
    const groups = SHAPE.exec(presented.reveal())?.groups;
    const person = groups?.person;
    const generation = groups?.generation;
    const code = groups?.code;
    if (person === undefined || generation === undefined || code === undefined) return undefined;
    const subject = { person, generation: Number(generation) };
    if (!Number.isSafeInteger(subject.generation)) return undefined;
    const valid = await crypto.subtle.verify(
      "HMAC",
      this.#key,
      bytesOf(code),
      new TextEncoder().encode(subjectText(subject)),
    );
    return valid ? subject : undefined;
  }
}

function subjectText(subject: PersonTokenSubject): string {
  return `${subject.person}.${subject.generation}`;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Only for a code the shape accepted: 64 hex digits.
function bytesOf(hexText: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hexText.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hexText.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
