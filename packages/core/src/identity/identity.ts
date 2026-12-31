/**
 * How the host verified the person who sent a message: a browser session or a
 * token, such as the CLI's or a script's. It holds no credential and nothing
 * a form claims. A message without it says only that how it was sent was not
 * recorded, never that it came from the CLI.
 */
export type PersonSentWith = (typeof PERSON_SENT_WITH)[number];
export const PERSON_SENT_WITH: readonly ["browser_session", "token"] = ["browser_session", "token"];

/**
 * Who the host verified a request came from: a person, named by the id of the
 * workspace user they signed in as, or nobody. A host that knows how it
 * verified the person gives that method in verifiedWith, never a credential.
 * A host that omits it leaves that fact unrecorded.
 *
 * Only people sign in. An agent is identified by its session token, which the
 * core issues and checks itself, so it never appears here. Another kind of
 * caller would be another variant of this union.
 */
export type Caller =
  | {
      readonly kind: "person";
      readonly id: string;
      readonly standing?: PersonStanding;
      readonly verifiedWith?: PersonSentWith;
    }
  | { readonly kind: "none" };

/**
 * A person as an event records them: kind and id alone (#420, 26 Dec 2026).
 * A caller's standing and verification method must stay off this record.
 * Explicit never fields prevent a caller assigned through a variable from
 * carrying extra keys into the log. Only MessageStored records the method,
 * separately from the sender.
 */
export type RecordedPerson = {
  readonly kind: "person";
  readonly id: string;
  readonly standing?: never;
  readonly verifiedWith?: never;
};

/**
 * What a host says of a person beyond who they are (#420, 26 Dec 2026): the
 * facts the core needs to judge who may start a topology, which only the host
 * can know, as it holds the deployment's people and who made each workspace.
 * A host that says nothing gives no standing, and the person may start a
 * topology, as before people other than the deployment's owner existed.
 */
export type PersonStanding = {
  /**
   * Whether the person may start a topology in the workspace the request is
   * for: in an open workspace only its maker may, or the deployment's owner
   * once its maker was removed. `unknown` when the host cannot tell now, as
   * when what it asks is down: an apply by anyone but an owner of the
   * topology then waits, a first apply or one over a topology that exists
   * alike, so the wait does not say which; an owner's apply, and every
   * other call, goes through.
   */
  readonly startsTopology: "yes" | "no" | "unknown";
  /**
   * Whether the person may make workspaces on the deployment. Such a person
   * is told that a topology's name is taken where another is not told
   * whether it exists, since they could learn that by making a workspace.
   */
  readonly makesWorkspaces: "yes" | "no";
  /**
   * Whether a topology this person plans or applies in the workspace the
   * request is for may raise a limit on sending above its default, or set
   * it to `none` (#470): `no` where the workspace's maker may not raise
   * them, or was removed and the person is not the deployment's owner. A
   * host judges it on a plan and an apply; on any other call nothing reads
   * it. `unknown` when the host cannot tell now: a plan or an apply that
   * raises a limit then waits, and one that raises none goes on.
   */
  readonly raisesLimits: "yes" | "no" | "unknown";
};

/** The longest person id a host may give, in UTF-16 code units: room for an email address or an OpenID Connect subject. */
export const PERSON_ID_MAX_LENGTH = 256;

/**
 * Whether a text can be a person's id: 1 to {@link PERSON_ID_MAX_LENGTH}
 * UTF-16 code units of well-formed text. Well-formed, since SQLite keeps a
 * lone surrogate as U+FFFD and two people would then read back as one.
 */
export function isPersonId(id: string): boolean {
  return id.length > 0 && id.length <= PERSON_ID_MAX_LENGTH && id.isWellFormed();
}

/**
 * Gives the verified person behind a request, or none. Sign-in stays outside
 * the core: the host reads and checks whatever credential the request carries
 * (a sign-in cookie, an owner token compared with a secret it holds) and
 * returns only the caller. Never a bearer token: the HTTP boundary reads one
 * as an agent's and does not ask identity about such a request. The core
 * never reads a sign-in credential, and none is ever part of a `Caller`. A person's id passes
 * {@link isPersonId}; the core records it as it is given, and treats an id
 * that fails as a fault in the host.
 *
 * A request with no credential, or with one the host does not accept, gives
 * none: that is an answer, not an error. The core then decides what nobody may
 * do. The answer is the host's at the time it is asked: asking twice about
 * one request gives the same answer unless the host changed in between, and a
 * sign-in the host revokes or reassigns counts from the next request it
 * identifies. The core asks once per request and keeps nothing. It throws
 * when the host cannot check, such as when a key it needs cannot be fetched,
 * and may throw when a host that records something about a caller it has
 * checked, before the core decides, cannot record it; each host's identity
 * says when. Either way the core stores nothing.
 */
export interface Identity {
  identify(request: Request): Promise<Caller>;
  /**
   * Whether the request comes from the deployment's owner, by the credential
   * only that owner holds, such as the owner token (#455, part 2). Asked
   * only of a request {@link identify} gave a person for, and only on the
   * routes that close and open a workspace and the read of what a close
   * would stop, `workspace_positions`, which no one else may call. A
   * host with no deployment owner leaves it out, and nobody closes or opens
   * a workspace there. It throws, as `identify` does, when the host cannot
   * check.
   */
  ownsDeployment?(request: Request): Promise<boolean>;
  /**
   * Whether the person named by `person` can still sign in, as the host
   * holds its people now (#462 part 4): the core asks it to count the owners
   * of a topology, since an owner who cannot sign in can manage nothing. A
   * host that holds no people of its own beyond the one it signs in answers
   * `signs_in` for every id, as before any host could say otherwise. It
   * throws when the host cannot tell now, as `identify` does, so the call
   * waits and stores nothing: a guess could leave a topology with no owner
   * who can manage it.
   */
  canSignIn(person: string): Promise<PersonSignIn>;
}

/**
 * Whether a person can still sign in: `signs_in`, `removed` for one the
 * deployment removed, and `never_held` for an id the host holds nobody by.
 * Only `signs_in` counts as an owner; the other two say why a takeover took
 * the role, as its `reason`.
 */
export type PersonSignIn = "signs_in" | "removed" | "never_held";
