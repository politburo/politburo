import { type Caller, type Identity, type PersonSignIn, type PersonStanding, Secret } from "@politburo/core";
import type {
  DirectoryPerson,
  DirectoryWorkspace,
  NotedTopology,
  WorkspaceClaim,
} from "../directory-object/directory-object.ts";
import { afterThrow } from "../object-call/object-call.ts";
import type { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";

/**
 * What identity asks the directory: the person it holds under an id and the
 * workspace it noted under a name, and what it tells it: that a call that may
 * bind a role is about to reach a workspace, and whether a topology is
 * applied there already.
 */
export interface PeopleDirectory {
  person(id: string): Promise<DirectoryPerson | undefined>;
  workspace(name: string): Promise<DirectoryWorkspace | undefined>;
  noteWorkspace(name: string, topology: NotedTopology, now?: number): Promise<void>;
  claimWorkspace(given: {
    readonly name: string;
    readonly person: string;
    readonly claimId: string;
    readonly topology: NotedTopology;
    readonly now: number;
  }): Promise<WorkspaceClaim>;
}

/**
 * What {@link DeploymentIdentity.claim} gives the workspace's object (#470
 * part 5): nobody, where the request carries no person token the directory
 * holds at its generation, or the directory's answer to the person's claim,
 * with the person's id.
 */
export type ClaimAnswer = { readonly kind: "nobody" } | (WorkspaceClaim & { readonly person: string });

/**
 * The routes on which the deployment owner's call waits on the directory,
 * and on which identity notes the workspace before the core is called (#420
 * part 3b): a person comes to hold a role in a topology only through one of
 * them, so a workspace noted before each is one removal can find. Of the
 * owner's other routes only `plan_topology` reaches the directory, for her
 * standing on the {@link BOUNDED_ROUTES}, and no session's route does.
 * A takeover is the fourth way to come to hold a role (#462 part 4), and it
 * needs no note: it makes the deployment's owner an owner, whom removal
 * never looks for, and runs only in a workspace removal found noted.
 */
export const NOTED_ROUTES: ReadonlySet<string> = new Set(["apply_topology", "bind_role", "unbind_role"]);

/**
 * The routes that judge whether a topology may raise the limits on sending,
 * on which identity reads the workspace's maker for the caller's standing
 * (#470): a plan, which notes nothing, and an apply. The owner's standing is
 * read on these as well as on the {@link NOTED_ROUTES}.
 */
export const BOUNDED_ROUTES: ReadonlySet<string> = new Set(["plan_topology", "apply_topology"]);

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

// The owner makes workspaces, and a person makes one only by the claim of
// #470 part 5, in the name it holds, up to their number. Who starts a topology in a workspace, and whether it may
// raise the limits, is its maker's, which the directory holds; the owner's
// standing off the routes that read it, and a person's, are fixed, and on
// a route that does not read it nothing judges whether the limits are raised.
const OWNER_STANDING: PersonStanding = { startsTopology: "yes", makesWorkspaces: "yes", raisesLimits: "yes" };
const OWNER_UNKNOWN: PersonStanding = { startsTopology: "unknown", makesWorkspaces: "yes", raisesLimits: "unknown" };
const PERSON_STANDING: PersonStanding = { startsTopology: "no", makesWorkspaces: "no", raisesLimits: "no" };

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
 * directory, and so does the owner's on the {@link NOTED_ROUTES} and the
 * {@link BOUNDED_ROUTES} alone, so no session and no other call of the
 * owner's waits on it. There the owner may
 * start a topology when the workspace's maker is the owner, whom an absent
 * note or maker means, or a person removed or never held, since the right
 * then passes to the owner (the owners' ruling on PR #409); a person may
 * when they are its maker. While the directory cannot answer, an owner's
 * plan or apply is told the standing is `unknown`, which the core refuses as
 * a wait only where the owner holds no owner's role in the topology or the
 * file raises a limit on sending, so an owner applies again to a topology
 * that exists, at the limits' defaults; an owner's bind or unbind, and
 * every person token's request, throw {@link DirectoryUnavailable}, so a
 * role is bound or unbound only where the directory answered a moment
 * before. A workspace where no topology is applied answers such a call
 * before identity is asked, so none reaches a workspace whose first apply
 * went unnoted.
 *
 * Once a caller is known to be the owner or a person the directory holds, a
 * call on one of the {@link NOTED_ROUTES} notes the workspace before identity
 * answers, and so before the core decides, so a note cannot be lost after
 * the answer, while a note left by a call the core then refuses costs one
 * look at removal (the lead's ruling on PR #439). It carries whether a
 * topology is applied in the workspace, as the object read it before the
 * call, and where one is it marks the workspace opened too, so one whose
 * first apply went unnoted, or that was applied to before the mark existed,
 * is marked at its next apply, bind or unbind (#420 part 3c). A caller identity answers as nobody causes no note: one with no
 * credential, a session's token or a token nobody signed never reaches the
 * directory, and a token of a person removed, or of an earlier generation,
 * reaches it only for the read that finds them not held. The
 * note follows the rules of every question to the directory: a reset is
 * asked once more, one it cannot write throws {@link DirectoryUnavailable},
 * and any other error is a fault. The owner's apply alone goes on without
 * its note, told through `noteMissed`: the most it can bind is the
 * deployment's owner, by a topology's first apply where the directory
 * answered the standing a moment before, and the owner is no person a
 * removal looks for. A person's first apply binds the person, so it waits
 * for the claim of its name, which the workspace object takes before
 * identity, and a person's other calls wait for their note (#470 part 5).
 */
export class DeploymentIdentity implements Identity {
  readonly #owner: OwnerIdentity;
  readonly #ownerPersonId: string | undefined;
  readonly #deploymentSecret: Secret<string> | undefined;
  readonly #directory: (() => PeopleDirectory) | undefined;
  readonly #askingAgain: (first: unknown) => void;
  readonly #noteMissed: (error: unknown) => void;
  readonly #standingUnknown: (error: unknown) => void;
  readonly #workspace: string;
  readonly #topology: NotedTopology;
  readonly #now: number | undefined;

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
    /** Told why an owner's apply goes on without its note, which the next noted call writes. */
    readonly noteMissed: (error: unknown) => void;
    /**
     * Told why the owner's plan or apply goes on with an unknown standing, so
     * a refusal to raise a limit while the directory cannot answer has its
     * cause in the logs: a plan writes no note to miss (#470).
     */
    readonly standingUnknown: (error: unknown) => void;
    /** The workspace whose object asks, by the name the directory notes it under. */
    readonly workspace: string;
    /** Whether the workspace's own storage holds a topology applied, read before the call, which the note carries. */
    readonly topology: NotedTopology;
    /**
     * The call's time, which a note of a workspace with no topology carries,
     * so the deployment owner's note renews their row's time as a claim does
     * (#470 part 5). Absent, a note writes no time.
     */
    readonly now?: number;
  }) {
    this.#owner = given.owner;
    this.#ownerPersonId = given.ownerPersonId;
    this.#deploymentSecret = given.deploymentSecret;
    this.#directory = given.directory;
    this.#askingAgain = given.askingAgain;
    this.#noteMissed = given.noteMissed;
    this.#standingUnknown = given.standingUnknown;
    this.#workspace = given.workspace;
    this.#topology = given.topology;
    this.#now = given.now;
  }

  async identify(request: Request): Promise<Caller> {
    const route = routeOf(request);
    const owner = await this.#owner.identify(request);
    if (owner.kind === "person") {
      // Where no topology is applied, the note comes first, so a claim of
      // another person's that has lapsed is taken over before the standing
      // reads whose the workspace is (#470 part 5); elsewhere it is the last
      // thing asked before the core, as it always was.
      if (this.#topology === "none") await this.#note(route, "owner");
      const standing = await this.#ownerStanding(route);
      if (this.#topology === "applied") await this.#note(route, "owner");
      return { kind: "person", verifiedWith: "token", id: owner.id, standing };
    }
    const found = await this.#heldPerson(request);
    if (found === undefined) return NOBODY;
    const { subject, held } = found;
    // Where nothing is applied the only route here is a person's first
    // apply, whose claim wrote the row already: the owner's note would only
    // write it again with the owner's rules (#470 part 5).
    if (this.#topology !== "none") await this.#note(route, "person");
    if (route === undefined || !BOUNDED_ROUTES.has(route)) {
      return { kind: "person", verifiedWith: "token", id: subject.person, standing: PERSON_STANDING };
    }
    const maker = (await this.#ask((asked) => asked.workspace(this.#workspace)))?.maker;
    // The standing to make workspaces is given only in the workspace whose
    // name the person's claim holds (#470 part 5), with a number above 0.
    // The core answers one who has it as known, so given in every workspace
    // it would let a person holding no role tell a workspace that exists
    // from a name nobody opened (the second review of PR #477).
    const makesWorkspaces = held.workspaces > 0 && maker === subject.person ? "yes" : "no";
    const startsTopology = route === "apply_topology" && maker === subject.person ? "yes" : "no";
    const raisesLimits = await this.#raisesLimits(maker);
    return {
      kind: "person",
      verifiedWith: "token",
      id: subject.person,
      standing: { ...PERSON_STANDING, makesWorkspaces, startsTopology, raisesLimits },
    };
  }

  /**
   * Claims this workspace's name for the person whose token the request
   * carries, before their first apply where nobody opened it (#470 part 5),
   * checking the token as {@link identify} does: nobody for a request with
   * no person token the directory holds at its generation, the owner token
   * included, which needs no claim. The directory decides the rest in one
   * call, under `claimId`, at `now`. It asks the directory as every
   * question does, so one that cannot answer throws
   * {@link DirectoryUnavailable} and the apply waits.
   */
  async claim(request: Request, given: { readonly claimId: string; readonly now: number }): Promise<ClaimAnswer> {
    const found = await this.#heldPerson(request);
    if (found === undefined) return { kind: "nobody" };
    const person = found.subject.person;
    const answer = await this.#ask((asked) =>
      asked.claimWorkspace({
        name: this.#workspace,
        person,
        claimId: given.claimId,
        topology: this.#topology,
        now: given.now,
      }),
    );
    return { ...answer, person };
  }

  /**
   * Whether the request's token names a person the directory holds, not
   * removed, at the token's generation, who is allowed to make workspaces
   * (#470 part 5): the workspace's object then answers their apply in a name
   * a workspace is opened under as taken, where the core would answer it as
   * unknown, since such a person is choosing a name and is owed the word
   * that it is someone else's. Anyone else is answered as before. It asks
   * the directory as every question does.
   */
  async makesWorkspaces(request: Request): Promise<"yes" | "no"> {
    const found = await this.#heldPerson(request);
    return found !== undefined && found.held.workspaces > 0 ? "yes" : "no";
  }

  // The person a request's token names, where it is a person token signed
  // under the deployment's key, not for the owner's id, whose person the
  // directory holds, not removed, at the token's generation.
  async #heldPerson(
    request: Request,
  ): Promise<{ readonly subject: { readonly person: string }; readonly held: DirectoryPerson } | undefined> {
    const presented = PERSON.exec(request.headers.get("authorization") ?? "")?.groups?.token;
    if (presented === undefined || this.#directory === undefined) return undefined;
    const secret = this.#deploymentSecret;
    if (secret === undefined) {
      throw new Error("The deployment has no DEPLOYMENT_SECRET: no person token can be checked");
    }
    const subject = await (await PersonTokenKey.derive(secret)).verify(new Secret(presented));
    if (subject === undefined || subject.person === this.#ownerPersonId) return undefined;
    const held = await this.#ask((asked) => asked.person(subject.person));
    if (held === undefined || held.removed || held.generation !== subject.generation) return undefined;
    return { subject, held };
  }

  /**
   * Whether a person can still sign in, which the core asks to count a
   * topology's owners (#462 part 4): the deployment's owner can, a person the
   * directory holds can until removed, and an id it never gave belongs to
   * nobody. Without the directory every id signs in, as before there was
   * one. It asks the directory as every question does, so one that cannot
   * answer throws {@link DirectoryUnavailable} and the call waits.
   */
  async canSignIn(person: string): Promise<PersonSignIn> {
    if (this.#directory === undefined || person === this.#ownerPersonId) return "signs_in";
    const held = await this.#ask((asked) => asked.person(person));
    if (held === undefined) return "never_held";
    return held.removed ? "removed" : "signs_in";
  }

  // The owner's standing: asked of the directory on the noted routes and the
  // bounded ones alone, and without one, as before there was one. A plan and
  // an apply wait on a directory that cannot answer only where they must,
  // as the core judges `unknown`; a bind or an unbind throws.
  async #ownerStanding(route: string | undefined): Promise<PersonStanding> {
    const reads = route !== undefined && (NOTED_ROUTES.has(route) || BOUNDED_ROUTES.has(route));
    if (this.#directory === undefined || !reads) return OWNER_STANDING;
    try {
      const maker = (await this.#ask((asked) => asked.workspace(this.#workspace)))?.maker;
      if (maker === undefined) return OWNER_STANDING;
      const held = await this.#ask((asked) => asked.person(maker));
      if (held === undefined || held.removed) return OWNER_STANDING;
      // A maker held and not removed: the workspace is theirs, and its
      // limits are raised only as far as their allowance says.
      return { ...OWNER_STANDING, startsTopology: "no", raisesLimits: held.raisesLimits };
    } catch (error) {
      if (error instanceof DirectoryUnavailable && route !== undefined && BOUNDED_ROUTES.has(route)) {
        this.#standingUnknown(error);
        return OWNER_UNKNOWN;
      }
      throw error;
    }
  }

  // Whether a person's topology in this workspace may raise the limits
  // (#470): yes where it has no maker or one the directory never held, which
  // is the deployment owner's, the maker's own answer where they are held
  // and not removed, which the deployment's owner sets with `person allow`,
  // and no where they were removed, since only the deployment's owner may
  // then. The owner's own answer comes from #ownerStanding's read of the
  // same rows.
  async #raisesLimits(maker: string | undefined): Promise<"yes" | "no"> {
    if (maker === undefined) return "yes";
    const held = await this.#ask((asked) => asked.person(maker));
    if (held === undefined) return "yes";
    return held.removed ? "no" : held.raisesLimits;
  }

  // Notes the workspace before the core is called, on the noted routes alone
  // and where the deployment has a directory. Only the owner's apply goes on
  // when the note cannot be written.
  async #note(route: string | undefined, caller: "owner" | "person"): Promise<void> {
    if (this.#directory === undefined || route === undefined || !NOTED_ROUTES.has(route)) return;
    try {
      await this.#ask((asked) => asked.noteWorkspace(this.#workspace, this.#topology, this.#now));
    } catch (error) {
      if (!(error instanceof DirectoryUnavailable && caller === "owner" && route === "apply_topology")) throw error;
      this.#noteMissed(error);
    }
  }

  #ask<T>(question: (directory: PeopleDirectory) => Promise<T>): Promise<T> {
    const directory = this.#directory;
    if (directory === undefined) throw new Error("Identity asks the directory only where the deployment has one");
    return askDirectory({ directory, askingAgain: this.#askingAgain }, question);
  }
}

/**
 * Asks the directory a question by the rules of {@link DirectoryUnavailable}:
 * an error the platform marks `retryable`, and not `overloaded`, is told to
 * `askingAgain` and asked once more of a new stub; a marked error that is
 * left throws `DirectoryUnavailable`, and any other is thrown as it is, a
 * fault. Identity's questions and the workspace's object's opened mark both
 * go this way, so the directory's errors read alike wherever they are met.
 */
export async function askDirectory<D, T>(
  given: { readonly directory: () => D; readonly askingAgain: (first: unknown) => void },
  question: (directory: D) => Promise<T>,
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
