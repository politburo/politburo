import { type CommandId, commandId } from "../event/event.ts";
import type { Host } from "../host/host.ts";
import { type Caller, isPersonId } from "../identity/identity.ts";
import { authenticateSessionToken, type SessionCaller, type SessionTokenError } from "../position/session-token.ts";
import { err, ok, type Result } from "../result/result.ts";
import { Secret } from "../secret/secret.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// Who is calling over HTTP, worked out once per request before any operation
// runs. An agent presents the token the core issued it as a bearer token; a
// person is whoever the host's identity names. A request that carries a
// bearer token is an agent's, and identity is not asked: a token that does
// not check is refused, and never falls back to a person. So a host's own
// sign-in credential for a person must travel some other way than
// `Authorization: Bearer`, such as a cookie or another scheme.

/** A person the host identified. */
export type PersonCaller = Extract<Caller, { readonly kind: "person" }>;

/** No caller could be worked out: no bearer token, and the host's identity named nobody. */
export type CallerUnidentified = { readonly code: "caller_unidentified" };

/** A caller was worked out, but of a kind the route does not take: an agent on a person's route, or the reverse. */
export type CallerNotAllowed = { readonly code: "caller_not_allowed" };

export type CallerRefusal = CallerUnidentified | CallerNotAllowed | SessionTokenError;

/**
 * How a route works out its caller from a request, and what kind it takes.
 * Each route names one rule; the rule is the only place a request's
 * credentials are read.
 */
export interface CallerRule<C, R extends CallerRefusal> {
  resolve(request: Request, host: Host): Promise<Result<C, R>>;
}

/** A person only. An agent's request, with a token that checks, is `caller_not_allowed`. */
export const PERSON: CallerRule<PersonCaller, CallerRefusal> = {
  async resolve(request, host) {
    const caller = await callerOf(request, host);
    if (!caller.ok) return caller;
    return caller.value.kind === "person" ? ok(caller.value) : err({ code: "caller_not_allowed" });
  },
};

/** A position's session only. A person the host identified is `caller_not_allowed`. */
export const SESSION: CallerRule<SessionCaller, CallerRefusal> = {
  async resolve(request, host) {
    const caller = await callerOf(request, host);
    if (!caller.ok) return caller;
    return caller.value.kind === "position" ? ok(caller.value) : err({ code: "caller_not_allowed" });
  },
};

/** A person or a position's session, whichever the request carries. */
export const PERSON_OR_SESSION: CallerRule<PersonCaller | SessionCaller, CallerRefusal> = {
  resolve: (request, host) => callerOf(request, host),
};

/**
 * No caller: the call carries its own credential in its body, as report-in
 * carries its enrolment code. No header is read and identity is not asked.
 */
export const CREDENTIAL_IN_BODY: CallerRule<undefined, never> = {
  resolve: () => Promise.resolve(ok(undefined)),
};

// "Bearer", in any case, then the credential. A request whose Authorization
// header has this scheme is an agent's, whatever follows it.
const BEARER_SCHEME = /^bearer(?:\s+|$)/i;

async function callerOf(
  request: Request,
  host: Host,
): Promise<Result<PersonCaller | SessionCaller, CallerUnidentified | SessionTokenError>> {
  const authorization = request.headers.get("authorization");
  const scheme = authorization === null ? null : BEARER_SCHEME.exec(authorization);
  if (authorization !== null && scheme !== null) {
    return authenticateSessionToken(host, new Secret(authorization.slice(scheme[0].length)));
  }
  const caller = await host.identity.identify(request);
  switch (caller.kind) {
    case "none":
      return err({ code: "caller_unidentified" });
    case "person":
      // The identity contract promises such an id; one that breaks it is a fault in the host.
      if (!isPersonId(caller.id)) throw new Error("The host's identity named a person by an id that is not one");
      return ok({ kind: "person", id: caller.id });
    default:
      return unreachable(caller);
  }
}

/**
 * Whom a command id belongs to: the caller who sent it, or, for report-in,
 * which has no caller, the enrolment code it presents. A position is named
 * without its generation, so a session that replaced another can still
 * retry the command the other sent.
 */
export type CommandOwner =
  | { readonly kind: "person"; readonly id: string }
  | { readonly kind: "position"; readonly id: string }
  | { readonly kind: "enrolment_code"; readonly id: string };

/** The owner of a command a person or a session sends. */
export function ownerOf(caller: PersonCaller | SessionCaller): CommandOwner {
  switch (caller.kind) {
    case "person":
      return { kind: "person", id: caller.id };
    case "position":
      return { kind: "position", id: caller.position };
    default:
      return unreachable(caller);
  }
}

/**
 * The command id stored for an id a client gave: SHA-256, in lowercase hex,
 * over the operation, the owner's kind, the id given and the owner's id, in
 * that order with a colon after each of the first three. None of the first
 * three can hold a colon (an operation's name and a kind are fixed words,
 * and the id given has the id syntax), so the first three colons end them
 * and the owner's id, which may hold anything, is the rest: no two
 * different quadruples give the same text. So two callers who pick the same
 * id never meet, one caller's retry never reads another's outcome, and one
 * caller who uses an id for two operations sends two commands.
 *
 * 64 hex digits, which the id syntax admits.
 */
export async function storedCommandId(stored: {
  readonly operation: string;
  readonly owner: CommandOwner;
  readonly given: CommandId;
}): Promise<CommandId> {
  const { operation, owner, given } = stored;
  const text = `${operation}:${owner.kind}:${given}:${owner.id}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const made = commandId(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""));
  if (!made.ok) throw new Error(`A SHA-256 digest in hex did not parse as a command id: ${made.error.code}`);
  return made.value;
}
