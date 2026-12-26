import { type Caller, type Identity, type PersonStanding, Secret } from "@politburo/core";
import type { DirectoryPerson } from "../directory-object/directory-object.ts";
import { afterThrow } from "../object-call/object-call.ts";
import type { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";

/** What identity asks the directory: the person it holds under an id, or absent. */
export interface PeopleDirectory {
  person(id: string): Promise<DirectoryPerson | undefined>;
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

// Until makers are recorded, every workspace is the deployment owner's (the
// owners' ruling on PR #409): the owner starts a topology anywhere and makes
// workspaces, and a person does neither.
const OWNER_STANDING: PersonStanding = { startsTopology: "yes", makesWorkspaces: "yes" };
const PERSON_STANDING: PersonStanding = { startsTopology: "no", makesWorkspaces: "no" };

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
 * Every person comes with a standing. Only a person token's request reaches
 * the directory, so no session and none of the owner's calls wait on it;
 * while it cannot answer, `identify` throws {@link DirectoryUnavailable}.
 */
export class DeploymentIdentity implements Identity {
  readonly #owner: OwnerIdentity;
  readonly #ownerPersonId: string | undefined;
  readonly #deploymentSecret: Secret<string> | undefined;
  readonly #directory: (() => PeopleDirectory) | undefined;
  readonly #askingAgain: (first: unknown) => void;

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
  }) {
    this.#owner = given.owner;
    this.#ownerPersonId = given.ownerPersonId;
    this.#deploymentSecret = given.deploymentSecret;
    this.#directory = given.directory;
    this.#askingAgain = given.askingAgain;
  }

  async identify(request: Request): Promise<Caller> {
    const owner = await this.#owner.identify(request);
    if (owner.kind === "person") return { kind: "person", id: owner.id, standing: OWNER_STANDING };
    const presented = PERSON.exec(request.headers.get("authorization") ?? "")?.groups?.token;
    const directory = this.#directory;
    if (presented === undefined || directory === undefined) return NOBODY;
    const secret = this.#deploymentSecret;
    if (secret === undefined) {
      throw new Error("The deployment has no DEPLOYMENT_SECRET: no person token can be checked");
    }
    const subject = await (await PersonTokenKey.derive(secret)).verify(new Secret(presented));
    if (subject === undefined || subject.person === this.#ownerPersonId) return NOBODY;
    const held = await heldBy({ directory, askingAgain: this.#askingAgain }, subject.person);
    if (held === undefined || held.removed || held.generation !== subject.generation) return NOBODY;
    return { kind: "person", id: subject.person, standing: PERSON_STANDING };
  }
}

async function heldBy(
  given: { readonly directory: () => PeopleDirectory; readonly askingAgain: (first: unknown) => void },
  id: string,
): Promise<DirectoryPerson | undefined> {
  const { directory, askingAgain } = given;
  try {
    return await directory().person(id);
  } catch (first) {
    if (afterThrow(first) === "answer") throw unavailableOr(first);
    askingAgain(first);
    try {
      return await directory().person(id);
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
