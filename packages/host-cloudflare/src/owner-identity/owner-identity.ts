import { type Caller, type Identity, isPersonId, type Secret } from "@politburo/core";

/** The shortest owner token accepted, in bytes of its UTF-8 text: as long as a credential key, so it cannot be guessed. */
export const OWNER_TOKEN_MIN_BYTES = 32;

// The scheme in any case, as HTTP compares schemes, then the token. Not
// `Bearer`: the core reads a bearer token as an agent's and never asks
// identity about it.
const OWNER = /^owner +(?<token>\S+)$/i;

const NOBODY: Caller = { kind: "none" };

/**
 * The minimum version's identity: one owner token for the whole deployment.
 * A request carrying `Authorization: Owner <token>` with the deployment's
 * owner token comes from the owner, whose person id is a deployment setting;
 * any other request comes from nobody. With no owner token set, nobody is
 * the owner, which is an answer and not a fault.
 *
 * The presented token and the owner token are compared by their SHA-256
 * digests with the platform's `timingSafeEqual`, so the time taken says
 * nothing about how much of a guess was right, nor about the token's length.
 *
 * An owner token is set but cannot be used when it is shorter than
 * {@link OWNER_TOKEN_MIN_BYTES} or holds whitespace, which no header's token
 * can, or when the owner's person id is absent or
 * not one the core accepts: a request presenting an owner credential then
 * throws, as a fault in the deployment's set-up.
 */
export class OwnerIdentity implements Identity {
  readonly #token: Secret<string> | undefined;
  readonly #personId: string | undefined;

  constructor(owner: { readonly token: Secret<string> | undefined; readonly personId: string | undefined }) {
    this.#token = owner.token;
    this.#personId = owner.personId;
  }

  async identify(request: Request): Promise<Caller> {
    const presented = OWNER.exec(request.headers.get("authorization") ?? "")?.groups?.token;
    const token = this.#token;
    if (presented === undefined || token === undefined) return NOBODY;
    const personId = this.#personId;
    if (new TextEncoder().encode(token.reveal()).length < OWNER_TOKEN_MIN_BYTES) {
      throw new Error(`OWNER_TOKEN is shorter than ${OWNER_TOKEN_MIN_BYTES} bytes: the owner cannot be identified`);
    }
    // A header's token holds no whitespace, so such a token, a pasted newline
    // say, would never match: a fault to report, not nobody to answer.
    if (/\s/.test(token.reveal())) {
      throw new Error("OWNER_TOKEN holds whitespace, which no presented token can: the owner cannot be identified");
    }
    if (personId === undefined || !isPersonId(personId)) {
      throw new Error("OWNER_PERSON_ID is absent or not a person's id: the owner cannot be identified");
    }
    return (await sameText(presented, token.reveal())) ? { kind: "person", id: personId } : NOBODY;
  }
}

// Digests first: `timingSafeEqual` needs inputs of one length, and comparing
// the texts' lengths first would itself tell a caller the token's length.
async function sameText(presented: string, held: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(presented), digest(held)]);
  return crypto.subtle.timingSafeEqual(left, right);
}

async function digest(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}
