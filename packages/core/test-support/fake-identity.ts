import type { Caller, Identity, PersonStanding } from "../src/identity/identity.ts";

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

  /**
   * From now on, the person `credential` stands for comes with `standing`,
   * as a host that holds the deployment's people says of them; until a test
   * gives one, they come with none, as before any host could say.
   */
  standing(credential: string, standing: PersonStanding): void {
    const caller = this.#people.get(credential);
    if (caller?.kind !== "person") throw new Error("A standing is given to a credential signed in");
    this.#people.set(credential, { kind: "person", id: caller.id, standing: { ...standing } });
  }

  /** From now on, `credential` is not accepted. */
  signOut(credential: string): void {
    this.#people.delete(credential);
  }

  identify(request: Request): Promise<Caller> {
    const credential = PERSON.exec(request.headers.get("authorization") ?? "")?.[1];
    const caller = credential === undefined ? undefined : this.#people.get(credential);
    // A copy each time, so nothing the core is given is the object kept here.
    if (caller?.kind !== "person") return Promise.resolve({ kind: "none" });
    const { id, standing } = caller;
    return Promise.resolve(
      standing === undefined ? { kind: "person", id } : { kind: "person", id, standing: { ...standing } },
    );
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
