import type { Caller, Identity, PersonSentWith, PersonSignIn, PersonStanding } from "../src/identity/identity.ts";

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
  #owner: string | undefined;
  readonly #signIns = new Map<string, PersonSignIn | "unavailable">();

  /**
   * From now on, `canSignIn` answers `answer` for `personId`, or throws for
   * `unavailable`, as a host that cannot tell now does; until a test says,
   * every id signs in, as a host that holds no people of its own answers.
   */
  signsIn(personId: string, answer: PersonSignIn | "unavailable"): void {
    this.#signIns.set(personId, answer);
  }

  canSignIn(person: string): Promise<PersonSignIn> {
    const answer = this.#signIns.get(person) ?? "signs_in";
    if (answer === "unavailable")
      return Promise.reject(new Error(`The fake host cannot tell whether ${person} signs in`));
    return Promise.resolve(answer);
  }

  /** From now on, a request carrying `credential` comes from the person `personId`. */
  signIn(credential: string, personId: string, verifiedWith?: PersonSentWith): void {
    this.#people.set(credential, {
      kind: "person",
      id: personId,
      ...(verifiedWith === undefined ? {} : { verifiedWith }),
    });
  }

  /**
   * From now on, the person `credential` stands for comes with `standing`,
   * as a host that holds the deployment's people says of them; until a test
   * gives one, they come with none, as before any host could say.
   */
  standing(credential: string, standing: PersonStanding): void {
    const caller = this.#people.get(credential);
    if (caller?.kind !== "person") throw new Error("A standing is given to a credential signed in");
    this.#people.set(credential, { ...caller, standing: { ...standing } });
  }

  /** From now on, `credential` is not accepted. */
  signOut(credential: string): void {
    this.#people.delete(credential);
  }

  /**
   * From now on, a request carrying `credential` comes from the deployment's
   * owner too, as a host with an owner token says of it; until a test names
   * one, nobody owns the deployment, as on a host that leaves
   * `ownsDeployment` out.
   */
  ownDeployment(credential: string): void {
    if (this.#people.get(credential)?.kind !== "person")
      throw new Error("The deployment's owner is a credential signed in");
    this.#owner = credential;
  }

  ownsDeployment(request: Request): Promise<boolean> {
    const credential = PERSON.exec(request.headers.get("authorization") ?? "")?.[1];
    return Promise.resolve(credential !== undefined && credential === this.#owner && this.#people.has(credential));
  }

  identify(request: Request): Promise<Caller> {
    const credential = PERSON.exec(request.headers.get("authorization") ?? "")?.[1];
    const caller = credential === undefined ? undefined : this.#people.get(credential);
    // A copy each time, so nothing the core is given is the object kept here.
    if (caller?.kind !== "person") return Promise.resolve({ kind: "none" });
    return Promise.resolve({
      ...caller,
      ...(caller.standing === undefined ? {} : { standing: { ...caller.standing } }),
    });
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
