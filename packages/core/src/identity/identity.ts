/**
 * Who the host verified a request came from: a person, named by the id of the
 * workspace user they signed in as, or nobody.
 *
 * Only people sign in. An agent is identified by its session token, which the
 * core issues and checks itself, so it never appears here. Another kind of
 * caller would be another variant of this union.
 */
export type Caller = { readonly kind: "person"; readonly id: string } | { readonly kind: "none" };

/**
 * Gives the verified person behind a request, or none. Sign-in stays outside
 * the core: the host reads and checks whatever credential the request carries
 * (a sign-in cookie, a bearer token, an owner token compared with a secret it
 * holds) and returns only the caller. The core never reads a sign-in
 * credential, and none is ever part of a `Caller`.
 *
 * A request with no credential, or with one the host does not accept, gives
 * none: that is an answer, not an error. The core then decides what nobody may
 * do. Asking twice about one request gives the same answer. It throws only
 * when the host cannot check at all, such as when a key it needs cannot be
 * fetched.
 */
export interface Identity {
  identify(request: Request): Promise<Caller>;
}
