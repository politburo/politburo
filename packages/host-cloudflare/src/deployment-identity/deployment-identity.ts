import { type Caller, type Identity, type PersonStanding, Secret } from "@politburo/core";
import type { DirectoryPerson, DirectoryWorkspace } from "../directory-object/directory-object.ts";
import { afterThrow } from "../object-call/object-call.ts";
import type { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";

/** What identity asks the directory: the person it holds under an id, and the workspace it noted under a name. */
export interface PeopleDirectory {
  person(id: string): Promise<DirectoryPerson | undefined>;
  workspace(name: string): Promise<DirectoryWorkspace | undefined>;
}

/**
 * The routes on which the deployment owner's call waits on the directory,
 * and after whose answer the workspace's object notes the workspace (#420
 * part 3b): a person comes to hold a role in a topology only through one of
 * them, so a workspace noted after each is one removal can find. Every other
 * route of the owner's, and every session's, never reaches the directory.
 */
export const NOTED_ROUTES: ReadonlySet<string> = new Set(["apply_topology", "bind_role", "unbind_role"]);

const ROUTE = /^\/v1\/(?<operation>[a-z_]+)$/;

/** The route a request to the workspace's object names, as the core reads it, or absent for none. */
export function routeOf(request: Request): string | undefined {
  return ROUTE.exec(new URL(request.url).pathname)?.groups?.operation;
}

/**
 * The directory could not answer: its stub threw an error the platform marks
 * `retryable` or `overloaded`, as a reset or a busy object's is. A
 * `retryable` error is asked once more of a new stub first, as the Worker
 * asks a workspace's object, unless it is also `overloaded`, since asking
 * again adds to the load; this is thrown when that try fails too, or for an
 * `overloaded` one at once. The workspace's object answers the request 503
 * `host_unavailable`, so the caller asks again, and logs the cause as a
 * notice. Any other error from the directory, such as a schema step that
 * differs, is a fault, answered 500, since asking again would meet it again.
 */
export class DirectoryUnavailable extends Error {
  constructor(cause: unknown) {
    super("The deployment's directory could not answer", { cause });
    this.name = "DirectoryUnavailable";
  }
}

// The owner makes workspaces, and a person does not until `person add` says
// what they may. Who starts a topology in a workspace is its maker's, which
// the directory holds; the owner's standing off the routes that read it, and
// a person's, are fixed.
const OWNER_STANDING: PersonStanding = { startsTopology: "yes", makesWorkspaces: "yes" };
const OWNER_UNKNOWN: PersonStanding = { startsTopology: "unknown", makesWorkspaces: "yes" };
const PERSON_STANDING: PersonStanding = { startsTopology: "no", makesWorkspaces: "no" };
const PERSON_MAKER: PersonStanding = { startsTopology: "yes", makesWorkspaces: "no" };

// The scheme in any case, then the token, as the owner's is read.
const PERSON = /^person +(?<token>\S+)$/i;

const NOBODY: Caller = { kind: "none" };

/**
 * The deployment's identity (#420): the owner by the owner token, and each
 * person the directory holds by a person token.
 *
 * The owner token is read first, under `Owner` or `Person`, so an owner token
 * that begins as a person token does goes on working. No person token gives
 * the owner's id: the directory draws no person's id equal to
 * `OWNER_PERSON_ID`, and a token whose person is the owner's id of today,
 * which a setting changed to an id the directory gave could make, is nobody,
 * so it never takes up the owner's roles. Any other `Person`
 * credential is checked as a person token: its code first, under the key
 * derived from `DEPLOYMENT_SECRET`, so a token nobody signed never reaches
 * the directory; then the directory, which must hold the person, not
 * removed, at the token's generation. Anything else is nobody: a token of an
 * earlier generation or of a person removed, and every person token where
 * the deployment has no directory, as before there was one.
 *
 * Every person comes with a standing. A person token's request reaches the
 * directory, and so does the owner's on the {@link NOTED_ROUTES} alone, so no
 * session and no other call of the owner's waits on it. There the owner may
 * start a topology when the workspace's maker is the owner, whom an absent
 * note or maker means, or a person removed or never held, since the right
 * then passes to the owner (the owners' ruling on PR #409); a person may
 * when they are its maker. While the directory cannot answer, an owner's
 * apply is told the standing is `unknown`, which the core refuses as a wait
 * only where the owner holds no owner's role in the topology, so an owner
 * applies again to a topology that exists; an owner's bind or unbind, and
 * every person token's request, throw {@link DirectoryUnavailable}, so no
 * role is bound or unbound in a workspace the directory has not noted.
 */
export class DeploymentIdentity implements Identity {
  readonly #owner: OwnerIdentity;
  readonly #ownerPersonId: string | undefined;
  readonly #deploymentSecret: Secret<string> | undefined;
  readonly #directory: (() => PeopleDirectory) | undefined;
  readonly #askingAgain: (first: unknown) => void;
  readonly #workspace: string;

  constructor(given: {
    readonly owner: OwnerIdentity;
    /** `OWNER_PERSON_ID` as set now, which no person token may give. */
    readonly ownerPersonId: string | undefined;
    readonly deploymentSecret: Secret<string> | undefined;
    /** A new stub for the deployment's directory, made for each try. */
    readonly directory: (() => PeopleDirectory) | undefined;
    /**
     * Told the first error before the directory is asked once more, so a
     * directory reset again and again shows in the logs, not only as slower
     * calls. Identity logs nothing itself; the workspace's object logs it.
     */
    readonly askingAgain: (first: unknown) => void;
    /** The workspace whose object asks, by the name the directory notes it under. */
    readonly workspace: string;
  }) {
    this.#owner = given.owner;
    this.#ownerPersonId = given.ownerPersonId;
    this.#deploymentSecret = given.deploymentSecret;
    this.#directory = given.directory;
    this.#askingAgain = given.askingAgain;
    this.#workspace = given.workspace;
  }

  async identify(request: Request): Promise<Caller> {
    const route = routeOf(request);
    const owner = await this.#owner.identify(request);
    if (owner.kind === "person") return { kind: "person", id: owner.id, standing: await this.#ownerStanding(route) };
    const presented = PERSON.exec(request.headers.get("authorization") ?? "")?.groups?.token;
    const directory = this.#directory;
    if (presented === undefined || directory === undefined) return NOBODY;
    const secret = this.#deploymentSecret;
    if (secret === undefined) {
      throw new Error("The deployment has no DEPLOYMENT_SECRET: no person token can be checked");
    }
    const subject = await (await PersonTokenKey.derive(secret)).verify(new Secret(presented));
    if (subject === undefined || subject.person === this.#ownerPersonId) return NOBODY;
    const held = await this.#ask((asked) => asked.person(subject.person));
    if (held === undefined || held.removed || held.generation !== subject.generation) return NOBODY;
    if (route !== "apply_topology") return { kind: "person", id: subject.person, standing: PERSON_STANDING };
    const made = await this.#ask((asked) => asked.workspace(this.#workspace));
    return {
      kind: "person",
      id: subject.person,
      standing: made?.maker === subject.person ? PERSON_MAKER : PERSON_STANDING,
    };
  }

  // The owner's standing: asked of the directory on the noted routes alone,
  // and without one, as before there was one.
  async #ownerStanding(route: string | undefined): Promise<PersonStanding> {
    if (this.#directory === undefined || route === undefined || !NOTED_ROUTES.has(route)) return OWNER_STANDING;
    try {
      const maker = (await this.#ask((asked) => asked.workspace(this.#workspace)))?.maker;
      if (maker === undefined) return OWNER_STANDING;
      const held = await this.#ask((asked) => asked.person(maker));
      return held === undefined || held.removed ? OWNER_STANDING : { ...OWNER_STANDING, startsTopology: "no" };
    } catch (error) {
      if (error instanceof DirectoryUnavailable && route === "apply_topology") return OWNER_UNKNOWN;
      throw error;
    }
  }

  #ask<T>(question: (directory: PeopleDirectory) => Promise<T>): Promise<T> {
    const directory = this.#directory;
    if (directory === undefined) throw new Error("Identity asks the directory only where the deployment has one");
    return asked({ directory, askingAgain: this.#askingAgain }, question);
  }
}

async function asked<T>(
  given: { readonly directory: () => PeopleDirectory; readonly askingAgain: (first: unknown) => void },
  question: (directory: PeopleDirectory) => Promise<T>,
): Promise<T> {
  const { directory, askingAgain } = given;
  try {
    return await question(directory());
  } catch (first) {
    if (afterThrow(first) === "answer") throw unavailableOr(first);
    askingAgain(first);
    try {
      return await question(directory());
    } catch (second) {
      throw unavailableOr(second);
    }
  }
}

function unavailableOr(cause: unknown): unknown {
  return marked(cause, "retryable") || marked(cause, "overloaded") ? new DirectoryUnavailable(cause) : cause;
}

function marked(error: unknown, mark: "retryable" | "overloaded"): boolean {
  return error instanceof Error && mark in error && Reflect.get(error, mark) === true;
}
