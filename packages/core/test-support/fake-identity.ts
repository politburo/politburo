import type { Caller, Identity } from "../src/identity/identity.ts";

const PERSON = /^Person (\S+)$/;

/**
 * The fake host's identity. A test says which credential stands for which
 * person, and a request carries one as `Authorization: Person <credential>`.
 * Any other request gives none. The core sees only the caller.
 *
 * Not `Bearer`: the HTTP boundary reads a bearer token as an agent's and does
 * not ask identity about such a request, so a host's credential for a person
 * travels some other way.
 */
export class FakeIdentity implements Identity {
  readonly #people = new Map<string, Caller>();

  /** From now on, a request carrying `credential` comes from the person `personId`. */
  signIn(credential: string, personId: string): void {
    this.#people.set(credential, { kind: "person", id: personId });
  }

  /** From now on, `credential` is not accepted. */
  signOut(credential: string): void {
    this.#people.delete(credential);
  }

  identify(request: Request): Promise<Caller> {
    const credential = PERSON.exec(request.headers.get("authorization") ?? "")?.[1];
    const caller = credential === undefined ? undefined : this.#people.get(credential);
    return Promise.resolve(caller ?? { kind: "none" });
  }
}

/** A request that carries `credential` the way {@link FakeIdentity} reads it. */
export function requestWith(credential: string): Request {
  return new Request("https://workspace.invalid/", { headers: { authorization: personAuthorization(credential) } });
}

/** The `Authorization` header value that carries `credential` the way {@link FakeIdentity} reads it. */
export function personAuthorization(credential: string): string {
  return `Person ${credential}`;
}
