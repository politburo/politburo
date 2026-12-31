import { markUnasked } from "../ask-lapse/ask-lapse.ts";
import { claimedSubject } from "../credential/credential.ts";
import { expireDrain } from "../drain-end/drain-end.ts";
import { dueAt } from "../due/due.ts";
import { type CommandId, commandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { type Caller, isPersonId, PERSON_SENT_WITH, type PersonStanding } from "../identity/identity.ts";
import { type Contact, recordContact } from "../last-heard/last-heard.ts";
import type { MailboxTokenCaller } from "../mailbox-caller/mailbox-caller.ts";
import { checkListenerToken, type MailboxTokenInvalid, mailboxTokenSubject } from "../mailbox-token/mailbox-token.ts";
import {
  checkSessionToken,
  type HeldNow,
  type SessionCaller,
  type SessionPositionDraining,
  type SessionToken,
  type SessionTokenError,
} from "../position/session-token.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import { holdsARoleHere } from "../role-bindings/role-holder.ts";
import { Secret } from "../secret/secret.ts";
import { type SessionLink, sessionLinkOf } from "../session-link/session-link.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { Instant } from "../time/time.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import {
  closedNow,
  WORKSPACE_CLOSED,
  type WorkspaceClosedRefusal,
} from "../workspace-closing/workspace-closed-refusal.ts";

// Who is calling over HTTP, worked out once per request before any operation
// runs. An agent presents the token the core issued it as a bearer token; a
// person is whoever the host's identity names. A request that carries a
// bearer token is an agent's, and identity is not asked: a token that does
// not check is refused, and never falls back to a person. So a host's own
// sign-in credential for a person must travel some other way than
// `Authorization: Bearer`, such as a cookie or another scheme.
//
// A token that checks is a contact from its session, recorded here, where the
// token is accepted, so no route can forget it: whatever the route then
// refuses, a person's route included, the session was alive to call. The
// receive rule records a mailbox token's contact as an ask for mail too, since
// only a listener holds that token and receive is the one route that takes
// it; a receive under the session token, as `inbox` makes, is a contact alone.
// So a session whose listener has gone shows as heard from and not asking. A
// token refused records nothing.
//
// A draining session's token is narrowed here too, by the route's class, so
// no operation a drain does not allow runs for it (23 Dec 2026, #257). Its
// contact is recorded first, as for any token that checks: the session was
// alive to call, and a supervisor or an owner judging whether it is still
// there to hand over should see it.

/** A person the host identified. */
export type PersonCaller = Extract<Caller, { readonly kind: "person" }>;

/** No caller could be worked out: no bearer token, and the host's identity named nobody. */
export type CallerUnidentified = { readonly code: "caller_unidentified" };

/** A caller was worked out, but of a kind the route does not take: an agent on a person's route, or the reverse. */
export type CallerNotAllowed = { readonly code: "caller_not_allowed" };

/**
 * A person the host identified who holds no role in any topology of this
 * workspace and may neither make a workspace nor start a topology here
 * (#420 part 3c). They are answered as a workspace nobody opened answers
 * anyone, `route_unknown`, so what such a person learns of a well-formed call
 * to a workspace they hold no place in is the same whether a topology was
 * applied there or not. The route answers so where it serves a person: a
 * command this person sent before, whose outcome is stored under its id, goes
 * on to its operation, so a retry is answered as on any other call (see
 * {@link Resolved}). A route for sessions alone serves no person's command, so
 * {@link SESSION} answers so itself.
 */
export type PersonUnknownHere = { readonly code: "route_unknown" };

export type CallerRefusal =
  | CallerUnidentified
  | CallerNotAllowed
  | SessionTokenError
  | SessionPositionDraining
  | PersonUnknownHere
  | WorkspaceClosedRefusal;

/**
 * What a route does with the token of a session whose position drains:
 * serves it, as the calls that let it hand over are; refuses it as
 * `position_draining`, before the operation runs; or reads no token at all,
 * as report-in, whose credential is in its body. The table of operations
 * classes every route, and a rule that meets a class it cannot hold throws,
 * as a bug in that table.
 */
export type DrainingSessionCall = "allowed" | "refused" | "reads_no_token";

/** What the receive rule refuses: what any rule does, and a mailbox token that does not check. */
export type ReceiverRefusal = CallerRefusal | MailboxTokenInvalid;

/**
 * A position's listener, as a mailbox token proved it, with the last instant
 * the token is valid, so a wait the host holds for it ends by then.
 */
export type ListenerCaller = MailboxTokenCaller & { readonly validUntil: Instant };

/**
 * The name of each caller rule, as the table of operations shows it, so a
 * test that walks the table knows what credential each route takes.
 */
export type CallerName =
  | "person"
  | "deployment_owner"
  | "session"
  | "person_or_session"
  | "receiver"
  | "session_or_listener"
  | "credential_in_body";

/**
 * How a route works out its caller from a request, and what kind it takes.
 * Each route names one rule; the rule is the only place a request's
 * credentials are read.
 */
export interface CallerRule<C, R extends DomainError> {
  readonly name: CallerName;
  resolve(call: {
    readonly request: Request;
    readonly host: Host;
    readonly context: CallContext;
    readonly drainingSession: DrainingSessionCall;
  }): Promise<Result<Resolved<C>, R>>;
}

/**
 * The caller a rule worked out, and whether it is a session whose position
 * drains, served because the route allows a drain. The route tells such a
 * session to hand over when its client asks to hear it, and by when, where the
 * drain's apply gave a limit (25 Dec 2026, #362). `unknownHere` marks a
 * person who holds no place in this workspace, whom the route answers as
 * {@link PersonUnknownHere} says.
 */
export type Resolved<C> = { readonly caller: C; readonly draining?: Draining; readonly unknownHere?: true };

/** A drain a session is served under: the last instant it may run, where its apply gave a limit. */
export type Draining = { readonly drainEndsBy?: Instant };

/** The parts of a call a caller rule reads. */
type ResolveCall = Parameters<CallerRule<unknown, never>["resolve"]>[0];

/**
 * A person only. An agent's request, with a token that checks, is `caller_not_allowed`, but for a draining
 * session's on a route classed `refused`, which is `position_draining`.
 */
export const PERSON: CallerRule<PersonCaller, CallerRefusal> = {
  name: "person",
  async resolve(call) {
    const caller = await callerOf(call);
    if (!caller.ok) return caller;
    const { caller: found, unknownHere } = caller.value;
    if (found.kind !== "person") return err({ code: "caller_not_allowed" });
    return ok(unknownHere === undefined ? { caller: found } : { caller: found, unknownHere });
  },
};

/**
 * The deployment's owner only, as the host's identity says of the request
 * (#455, part 2): a person the host does not say is the owner, a host that
 * says of no one, and an agent's request are each `caller_not_allowed`, but
 * for a person who holds no place here, who is answered `route_unknown` as
 * {@link PersonUnknownHere} says. The owner is never one, since they may
 * make workspaces.
 */
export const DEPLOYMENT_OWNER: CallerRule<PersonCaller, CallerRefusal> = {
  name: "deployment_owner",
  async resolve(call) {
    const person = await PERSON.resolve(call);
    if (!person.ok) return person;
    if (person.value.unknownHere === true) return err({ code: "route_unknown" });
    const owns = await call.host.identity.ownsDeployment?.(call.request);
    return owns === true ? ok({ caller: person.value.caller }) : err({ code: "caller_not_allowed" });
  },
};

/**
 * A position's session only. A person the host identified is
 * `caller_not_allowed`, but for one who holds no place in this workspace,
 * who is answered as {@link PersonUnknownHere} says, since no session-only
 * route serves a person's retry and a 403 here would say the workspace is there.
 */
export const SESSION: CallerRule<SessionCaller, CallerRefusal> = {
  name: "session",
  async resolve(call) {
    const caller = await callerOf(call);
    if (!caller.ok) return caller;
    const { caller: found, draining, unknownHere } = caller.value;
    if (found.kind !== "position")
      return err(unknownHere === true ? { code: "route_unknown" } : { code: "caller_not_allowed" });
    return ok(draining === undefined ? { caller: found } : { caller: found, draining });
  },
};

/** A person or a position's session, whichever the request carries. */
export const PERSON_OR_SESSION: CallerRule<PersonCaller | SessionCaller, CallerRefusal> = {
  name: "person_or_session",
  resolve: (call) => callerOf(call),
};

/**
 * Whoever may receive: a person, a position's session, or a position's
 * listener holding a mailbox token. A bearer token is read as a mailbox token
 * when its claimed subject has a mailbox token's shape (a position, a
 * generation and an instant), and as a session token otherwise, so each
 * request's token is checked once, by one check. The shape is not secret; the
 * check decides. A text of neither shape is `session_token_invalid`.
 */
export const RECEIVER: CallerRule<PersonCaller | SessionCaller | ListenerCaller, ReceiverRefusal> = {
  name: "receiver",
  async resolve({ request, host, context, drainingSession }) {
    const token = bearerToken(request);
    if (token === undefined) return resolvedPerson(request, host);
    const claimed = mailboxTokenSubject(claimedSubject(token) ?? "");
    // A receive under the session token, as `inbox` makes, is no ask: only a
    // listener holds the mailbox token, and an ask says a listener is there.
    if (!claimed.ok) return sessionOf({ request, host, token, context, kind: "other", drainingSession });
    const listener = await checkListenerToken(host, { token, now: context.now });
    if (!listener.ok) return listener;
    // After the token checks, so the answer tells only a session of this workspace that it is closed.
    if (await closedNow(host)) return err(WORKSPACE_CLOSED);
    const link = sessionLinkOf(request);
    await heardFrom(host, {
      session: listener.value.caller,
      now: context.now,
      kind: "receive",
      ...(link === undefined ? {} : { link }),
    });
    if (await expiredBefore(host, { checked: listener.value, position: listener.value.caller.position, context })) {
      return err({ code: "session_position_retired" });
    }
    const narrowed = narrowedFor(listener.value, drainingSession);
    // The token checked, and its kind's reader accepts one text per value, so
    // the subject the text claims is the one its code covers.
    if (!narrowed.ok) return narrowed;
    const caller = { ...narrowed.value.caller, validUntil: claimed.value.validUntil };
    return ok(narrowed.value.draining === undefined ? { caller } : { caller, draining: narrowed.value.draining });
  },
};

/**
 * A position's session or its listener, whichever token the request carries,
 * as {@link RECEIVER} reads it, and never a person, who is refused as
 * {@link SESSION} refuses one: a read only a session has, such as its
 * unacked notices (#523), which its listener asks for when it starts.
 */
export const SESSION_OR_LISTENER: CallerRule<SessionCaller | ListenerCaller, ReceiverRefusal> = {
  name: "session_or_listener",
  async resolve(call) {
    const resolved = await RECEIVER.resolve(call);
    if (!resolved.ok) return resolved;
    const { caller, draining, unknownHere } = resolved.value;
    if (caller.kind === "person")
      return err(unknownHere === true ? { code: "route_unknown" } : { code: "caller_not_allowed" });
    return ok(draining === undefined ? { caller } : { caller, draining });
  },
};

/**
 * No caller: the call carries its own credential in its body, as report-in
 * carries its enrolment code. No header is read and identity is not asked.
 */
export const CREDENTIAL_IN_BODY: CallerRule<undefined, never> = {
  name: "credential_in_body",
  resolve: ({ drainingSession }) => {
    if (drainingSession !== "reads_no_token") {
      throw new Error(`A route whose credential is in its body is classed ${drainingSession} for a draining session`);
    }
    return Promise.resolve(ok({ caller: undefined }));
  },
};

// "Bearer", in any case, then the credential. A request whose Authorization
// header has this scheme is an agent's, whatever follows it.
const BEARER_SCHEME = /^bearer(?:\s+|$)/i;

/** The bearer token a request carries, or absent when its `Authorization` header is not of that scheme. */
function bearerToken(request: Request): Secret<string> | undefined {
  const authorization = request.headers.get("authorization");
  const scheme = authorization === null ? null : BEARER_SCHEME.exec(authorization);
  return authorization === null || scheme === null ? undefined : new Secret(authorization.slice(scheme[0].length));
}

async function callerOf(
  call: ResolveCall,
): Promise<
  Result<
    Resolved<PersonCaller | SessionCaller>,
    CallerUnidentified | SessionTokenError | SessionPositionDraining | WorkspaceClosedRefusal
  >
> {
  const { request, host, context, drainingSession } = call;
  const token = bearerToken(request);
  return token === undefined
    ? resolvedPerson(request, host)
    : sessionOf({ request, host, token, context, kind: "other", drainingSession });
}

/**
 * The session a bearer token speaks for, with the contact, of the kind the
 * route makes and with the link the request carries, recorded when it
 * checks, and then narrowed by the route's class when its position drains.
 */
async function sessionOf(checked: {
  readonly request: Request;
  readonly host: Host;
  readonly token: Secret<string>;
  readonly context: CallContext;
  readonly kind: Contact["kind"];
  readonly drainingSession: DrainingSessionCall;
}): Promise<Result<Resolved<SessionCaller>, SessionTokenError | SessionPositionDraining | WorkspaceClosedRefusal>> {
  const { request, host, token, context, kind, drainingSession } = checked;
  const session = await checkSessionToken(host, token);
  if (!session.ok) return session;
  // After the token checks, so only a session of this workspace is told it
  // is closed, and before the contact is recorded, so the refusal stores
  // nothing: no contact, no mark and no drain's end.
  if (await closedNow(host)) return err(WORKSPACE_CLOSED);
  const link = sessionLinkOf(request);
  await heardFrom(host, {
    session: session.value.caller,
    now: context.now,
    kind,
    ...(link === undefined ? {} : { link }),
  });
  if (await expiredBefore(host, { checked: session.value, position: session.value.caller.position, context })) {
    return err({ code: "session_position_retired" });
  }
  return narrowedFor(session.value, drainingSession);
}

/**
 * Whether the drain of a session that checked ran out before the call: its
 * apply gave a limit and the call's time is past it (#297). It is then
 * expired here, as the alarm would have, so the call meets the stop that the
 * drain's end gives its last session, `session_position_retired`, whatever
 * the route, and whether or not the alarm came first; the hand-over a
 * session sends just past its limit is refused by it too, since its drain
 * has ended. A drain ended between the check and the expiry is passed over
 * by the expiry, and the call is still past the limit, so it meets the stop
 * all the same.
 */
async function expiredBefore(
  host: Host,
  call: { readonly checked: HeldNow; readonly position: PositionId; readonly context: CallContext },
): Promise<boolean> {
  const { checked, position, context } = call;
  if (checked.hold !== "draining" || checked.drainEndsBy === undefined || context.now <= checked.drainEndsBy) {
    return false;
  }
  await expireDrain(host, { command: { position }, context });
  return true;
}

/**
 * The caller a token that checked makes on a route of the class given: a
 * session that holds its position is served on every route; a draining one
 * only on a route the drain allows, and on any other is `position_draining`.
 * Throws for a route classed as reading no token, since its rule read one.
 */
function narrowedFor<C>(
  checked: { readonly caller: C } & HeldNow,
  drainingSession: DrainingSessionCall,
): Result<Resolved<C>, SessionPositionDraining> {
  switch (drainingSession) {
    case "allowed":
      if (checked.hold !== "draining") return ok({ caller: checked.caller });
      return ok({
        caller: checked.caller,
        draining: checked.drainEndsBy === undefined ? {} : { drainEndsBy: checked.drainEndsBy },
      });
    case "refused":
      return checked.hold === "draining" ? err({ code: "position_draining" }) : ok({ caller: checked.caller });
    case "reads_no_token":
      throw new Error("A route classed as reading no token read a token");
    default:
      return unreachable(drainingSession);
  }
}

/**
 * Records that a session was heard from at `now`, and for a `receive` that it
 * asked for mail then too, in a transaction of its
 * own, after its token was checked in another. A later binding can come
 * between the two, and the record then names the earlier generation: a row of
 * the later generation, which its report-in writes, is kept over it, and
 * replaces it when written after (see `recordContact`). For the boundary's
 * caller rules and for report-in, the one route with no token. `link` is the
 * session's web address the request carried, absent when it carried none.
 * A receive, or a report-in that names `marks`, that finds the session's mail
 * unread and no mark marks it, in the same transaction, and asks wake once it
 * commits for the mark it wrote or found; a report-in also moves a mark due
 * later than its binding's wait to the end of that wait.
 */
export async function heardFrom(
  host: Pick<Host, "storage" | "wake">,
  heard: {
    readonly session: SessionToken;
    readonly now: Instant;
    readonly kind: Contact["kind"];
    readonly link?: SessionLink;
    /** Set by report-in, whose binding's mail an earlier session may have left unread, though it asks for none. */
    readonly marks?: "unread_mail";
  },
): Promise<void> {
  const { session, now, kind, link, marks } = heard;
  const due = await host.storage.transaction(async (tx) => {
    await recordContact(tx, {
      position: session.position,
      generation: session.generation,
      at: now,
      kind,
      ...(link === undefined ? {} : { link }),
    });
    // A listener's ask that finds mail waiting and no mark marks it, so a
    // session told its asks lapsed is judged again once it asks and then
    // stops (#14, step 2, change 3); any other contact is no ask, but for a
    // report-in, which marks the mail its new binding holds, so a session that
    // never listens is judged though nothing more is sent to it.
    return kind === "receive" || marks === "unread_mail"
      ? await markUnasked(tx, {
          position: session.position,
          generation: session.generation,
          now,
          // A report-in's binding starts a wait of its own, which a mark an earlier session's asks moved on would outlast.
          ...(marks === "unread_mail" ? { judged: "afresh" } : {}),
        })
      : undefined;
  });
  if (due !== undefined) await host.wake.callAt(due);
  // A report-in's binding marked, in its own transaction, the mail its
  // earlier sessions left open, due at once (#360, part 4): asked for here,
  // once the command is stored, as the unread mail's mark is. A retry asks
  // again for a mark still there, and a run that took it away left none.
  if (marks === "unread_mail") {
    const returnsDue = await host.storage.transaction((tx) =>
      dueAt(tx, { kind: "session_returns", stream: session.position }),
    );
    if (returnsDue !== undefined) await host.wake.callAt(returnsDue);
  }
}

/** The person the host identified, as a rule resolves one. */
async function resolvedPerson(
  request: Request,
  host: Host,
): Promise<Result<Resolved<PersonCaller>, CallerUnidentified>> {
  const person = await personOf(request, host);
  if (!person.ok) return person;
  const known = await knownHere(host, person.value);
  return ok(known ? { caller: person.value } : { caller: person.value, unknownHere: true });
}

/** The person the host's identity names for a request that carries no bearer token. */
async function personOf(request: Request, host: Host): Promise<Result<PersonCaller, CallerUnidentified>> {
  const caller = await host.identity.identify(request);
  switch (caller.kind) {
    case "none":
      return err({ code: "caller_unidentified" });
    case "person":
      // The identity contract promises such an id; one that breaks it is a fault in the host.
      if (!isPersonId(caller.id)) throw new Error("The host's identity named a person by an id that is not one");
      return ok(copiedPerson(caller));
    default:
      return unreachable(caller);
  }
}

// A person is known here who may make a workspace, who may start a topology
// here or whom the host cannot yet tell of, whose apply the core answers as a
// wait, or who holds a role in one of its topologies. A host that gives no
// standing, as one with no people but its owner, is answered as before.
async function knownHere(host: Host, person: PersonCaller): Promise<boolean> {
  const { standing } = person;
  if (standing === undefined || standing.makesWorkspaces === "yes" || standing.startsTopology !== "no") return true;
  return host.storage.transaction((tx) => holdsARoleHere(tx, person.id));
}

// Copied field by field, the standing too (#420), so nothing else the host's
// object carries reaches an operation. A standing whose values the contract
// does not name is a fault in the host, as an id that is not one is.
function copiedPerson(caller: PersonCaller): PersonCaller {
  const { id, standing, verifiedWith } = caller;
  if (verifiedWith !== undefined && !PERSON_SENT_WITH.includes(verifiedWith))
    throw new Error("The host's identity gave an unknown verification method");
  const person = { kind: "person" as const, id, ...(verifiedWith === undefined ? {} : { verifiedWith }) };
  if (standing === undefined) return person;
  const { startsTopology, makesWorkspaces, raisesLimits } = standing;
  if (!named(STARTS, startsTopology) || !named(MAKES, makesWorkspaces) || !named(RAISES, raisesLimits)) {
    throw new Error("The host's identity gave a person a standing the contract does not name");
  }
  return { ...person, standing: { startsTopology, makesWorkspaces, raisesLimits } };
}

// A value the record names. The type test comes first, since `Object.hasOwn`
// reads its key as text and would find `["yes"]` as `"yes"`.
function named(record: Readonly<Record<string, true>>, value: unknown): boolean {
  return typeof value === "string" && Object.hasOwn(record, value);
}

// Records over each union, so the compiler asks for a value the contract adds.
const STARTS: Readonly<Record<PersonStanding["startsTopology"], true>> = { yes: true, no: true, unknown: true };
const MAKES: Readonly<Record<PersonStanding["makesWorkspaces"], true>> = { yes: true, no: true };
const RAISES: Readonly<Record<PersonStanding["raisesLimits"], true>> = { yes: true, no: true, unknown: true };

/**
 * Whom a command id belongs to: the caller who sent it, or, for report-in,
 * which has no caller, the enrolment code or role invite it presents, with
 * the client's id: a role invite is redeemed by several sessions, each under
 * an id of its own. A position is named
 * without its generation, so a session that replaced another can still
 * retry the command the other sent; a session is a position with its
 * generation, for a command that belongs to one session alone, as an ack does.
 */
export type CommandOwner =
  | { readonly kind: "person"; readonly id: string }
  | { readonly kind: "position"; readonly id: string }
  | { readonly kind: "session"; readonly id: string }
  | { readonly kind: "enrolment_code"; readonly id: string }
  | { readonly kind: "role_invite"; readonly id: string }
  | { readonly kind: "standing_invite"; readonly id: string };

/** The owner of a command a person or a session sends: the person, or the position without its generation. */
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
 * The owner of a command that belongs to one session: the person, or the
 * position with its generation, written as the position's id, a dot and the
 * generation. A position's id holds no dot, so the text names one session.
 */
export function sessionOwnerOf(caller: PersonCaller | SessionCaller): CommandOwner {
  switch (caller.kind) {
    case "person":
      return { kind: "person", id: caller.id };
    case "position":
      return { kind: "session", id: `${caller.position}.${caller.generation}` };
    default:
      return unreachable(caller);
  }
}

/**
 * The command id stored for an id a client gave: SHA-256, in lowercase hex,
 * over the operation, the owner's kind, the id given, each part of what the
 * command is about, and the owner's id, in that order with a colon after each
 * but the last. None but the owner's id can hold a colon (an operation's
 * name and a kind are fixed words, the id given has the id syntax, and a
 * part is an id or a fixed word, which is checked), and an operation passes
 * the same number of parts on every call, so the colons end each and the
 * owner's id, which may hold anything, is the rest: no two different calls
 * give the same text. So two callers who pick the same id never meet, one
 * caller's retry never reads another's outcome, and one caller who uses an
 * id for two operations, or for two things an operation is about, sends two
 * commands.
 *
 * An ack is about its delivery: a stored ack is checked against it on a
 * retry, and the operation throws when it differs, so it scopes the id and
 * a reuse for another delivery is a new command. A processing ack also
 * passes the outcome a request names, and `finished` when it names none
 * (#296): a retry repeats what it first sent, so it finds its stored answer,
 * every id stored before #296 stays where it was, and the same id given with
 * another outcome is judged afresh: refused as
 * `delivery_processing_already_acked` when the ack first sent under the id
 * was recorded, and recorded when that one was refused and this one is
 * accepted.
 *
 * 64 hex digits, which the id syntax admits. Throws when a part holds a colon.
 */
export async function storedCommandId(stored: {
  readonly operation: string;
  readonly owner: CommandOwner;
  readonly given: CommandId;
  readonly about?: readonly string[];
}): Promise<CommandId> {
  const { operation, owner, given, about = [] } = stored;
  if (about.some((part) => part.includes(":"))) throw new Error("A part of what a command is about holds a colon");
  const text = `${operation}:${owner.kind}:${given}:${about.map((part) => `${part}:`).join("")}${owner.id}`;
  const made = commandId(await sha256Hex(text));
  if (!made.ok) throw new Error(`A SHA-256 digest in hex did not parse as a command id: ${made.error.code}`);
  return made.value;
}
