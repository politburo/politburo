import {
  type Caller,
  err,
  type Identity,
  isPersonId,
  ok,
  type PersonSignIn,
  type Result,
  Secret,
} from "@politburo/core";

/** The shortest owner token accepted, in bytes of its UTF-8 text: as long as a credential key, so it cannot be guessed. */
export const OWNER_TOKEN_MIN_BYTES = 32;

// The scheme in any case, as HTTP compares schemes, then the token. Not
// `Bearer`: the core reads a bearer token as an agent's and never asks
// identity about it. `Person` too, since an owner token may begin as a person
// token does and the CLI then sends that scheme (#420): a `Person` credential
// equal to the owner token is the owner's.
const OWNER = /^(?<scheme>owner|person) +(?<token>\S+)$/i;

const NOBODY: Caller = { kind: "none" };

/**
 * The deployment owner's identity: one owner token for the whole deployment.
 * A request carrying `Authorization: Owner <token>`, or `Person <token>`, with
 * the deployment's owner token comes from the owner, whose person id is a deployment setting;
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
 * not one the core accepts: a request presenting an owner credential under
 * `Owner` then throws, as a fault in the deployment's set-up, and one under
 * `Person` is nobody, so a person's token goes on to be checked as one.
 */
export class OwnerIdentity implements Identity {
  readonly #token: Secret<string> | undefined;
  readonly #personId: string | undefined;

  constructor(owner: { readonly token: Secret<string> | undefined; readonly personId: string | undefined }) {
    this.#token = owner.token;
    this.#personId = owner.personId;
  }

  /**
   * Every id signs in: the owner identity holds no people beyond the owner,
   * so it cannot tell, and a deployment without the directory counts owners
   * as before (#462 part 4).
   */
  canSignIn(_person: string): Promise<PersonSignIn> {
    return Promise.resolve("signs_in");
  }

  async identify(request: Request): Promise<Caller> {
    const groups = OWNER.exec(request.headers.get("authorization") ?? "")?.groups;
    const presented = groups?.token;
    if (presented === undefined) return NOBODY;
    const setUp = this.setUp();
    if (!setUp.ok) {
      // A `Person` credential is most likely a person's token, which an owner
      // set-up that cannot be used must not stop: that fault is the owner's
      // to meet, under `Owner`, and the host's version names it.
      if (groups?.scheme?.toLowerCase() === "person") return NOBODY;
      throw new Error(setUp.error.reason);
    }
    const owner = setUp.value;
    if (owner.kind === "none") return NOBODY;
    return (await sameText(presented, owner.token.reveal()))
      ? { kind: "person", verifiedWith: "token", id: owner.personId }
      : NOBODY;
  }

  /**
   * Whether the owner set-up can identify the owner: the owner's token and
   * person id when it can, the fault in the set-up when an owner token is set
   * and cannot be used, and no owner when none is set. `identify` throws the
   * fault for a request presenting an owner credential; a caller that only
   * tells the owner something, as the host's version is told, reads it here
   * and tells nobody (#375).
   */
  setUp(): Result<OwnerSetUp, OwnerSetUpFault> {
    const token = this.#token;
    if (token === undefined) return ok({ kind: "none" });
    const personId = this.#personId;
    if (new TextEncoder().encode(token.reveal()).length < OWNER_TOKEN_MIN_BYTES) {
      return ownerSetUpFault(
        `OWNER_TOKEN is shorter than ${OWNER_TOKEN_MIN_BYTES} bytes: the owner cannot be identified`,
      );
    }
    // A header's token holds no whitespace, so such a token, a pasted newline
    // say, would never match: a fault to report, not nobody to answer.
    if (/\s/.test(token.reveal())) {
      return ownerSetUpFault(
        "OWNER_TOKEN holds whitespace, which no presented token can: the owner cannot be identified",
      );
    }
    if (personId === undefined || !isPersonId(personId)) {
      return ownerSetUpFault("OWNER_PERSON_ID is absent or not a person's id: the owner cannot be identified");
    }
    return ok({ kind: "owner", token, personId });
  }
}

/** The owner a set-up that can be used names: none when no owner token is set. */
export type OwnerSetUp =
  | { readonly kind: "none" }
  | { readonly kind: "owner"; readonly token: Secret<string>; readonly personId: string };

/** An owner token that is set and cannot be used, with what is wrong with the set-up. */
export type OwnerSetUpFault = { readonly code: "owner_set_up_invalid"; readonly reason: string };

function ownerSetUpFault(reason: string): Result<never, OwnerSetUpFault> {
  return err({ code: "owner_set_up_invalid", reason });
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

/**
 * Whether `request` comes from the deployment's owner, judged from the
 * Worker's settings as the workspace's object judges it, for a part of the
 * host that only tells the owner something, such as the host's version
 * (#375) or a missing directory (#420). An owner set-up that cannot identify
 * anyone answers false, so nobody is told; the object meets the same fault
 * on the routes that ask who the caller is.
 */
export async function isOwnerRequest(given: {
  readonly request: Request;
  readonly env: Cloudflare.Env;
}): Promise<boolean> {
  const { request, env } = given;
  const identity = new OwnerIdentity({
    token: env.OWNER_TOKEN === undefined ? undefined : new Secret(env.OWNER_TOKEN),
    personId: env.OWNER_PERSON_ID,
  });
  if (!identity.setUp().ok) return false;
  return (await identity.identify(request)).kind === "person";
}
