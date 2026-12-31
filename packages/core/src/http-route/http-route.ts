import type { z } from "zod";
import type { CommandId } from "../event/event.ts";
import type { CallContext } from "../handler/call-context.ts";
import { readOutcome } from "../handler/command-outcome.ts";
import type { Host } from "../host/host.ts";
import type { CallerName, CallerRule, DrainingSessionCall, PersonUnknownHere } from "../http-caller/http-caller.ts";
import type { JsonObject } from "../json/json.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { type DomainError, err, ok, type Result } from "../result/result.ts";
import { SESSION_LINK_HEADER, type SessionLink, sessionLinkOf } from "../session-link/session-link.ts";
import { holdsStandingInvite, standingInviteField } from "../standing-invite-text/standing-invite-text.ts";
import { type Duration, duration, type Instant } from "../time/time.ts";

// One operation as an HTTP route: its caller worked out, its body read within
// a bound and parsed by its schema, the operation run, and its answer made
// plain JSON. Nothing the caller can send reaches a throw: each way a request
// can be wrong is a refusal with a stable code.

/** The most bytes a request body may hold: 1 MiB. A message body of 64 KiB fits with JSON escaping. */
export const REQUEST_BODY_MAX_BYTES = 1_048_576;

/**
 * The deepest a request body's arrays and objects may nest, the top one
 * counting as 1. Parsing and schemas recurse as deep as their input, so a
 * deeper body is refused before it is parsed. A topology document at its own
 * depth bound nests far less than this.
 */
export const REQUEST_DEPTH_MAX = 64;

/** Where in the body an input that does not parse went wrong: object keys and array indexes, from the top. */
export type InputPath = readonly (string | number)[];

/** What the route itself refuses, before the operation runs. */
export type RouteRefusal =
  | { readonly code: "standing_invite_in_text"; readonly field: string }
  /** The body holds more than {@link REQUEST_BODY_MAX_BYTES}. */
  | { readonly code: "request_body_too_large" }
  /** The body nests deeper than {@link REQUEST_DEPTH_MAX}. */
  | { readonly code: "request_body_too_deep" }
  /** The body is not UTF-8 JSON text. */
  | { readonly code: "request_body_not_json" }
  /** The body is JSON, but not the operation's input: `path` says where the first fault is. */
  | { readonly code: "request_invalid"; readonly path: InputPath }
  /** A person who holds no place in this workspace, on a call that is not a retry of theirs: see {@link PersonUnknownHere}. */
  | PersonUnknownHere;

/**
 * A wait the host is to hold, beside an answer that found nothing: until the
 * notice for `position`'s mail comes, then ask again, or at most `longest`,
 * then give the answer it has. Only a receive that asked to wait and found
 * nothing gives one.
 */
export type MailWait = { readonly position: PositionId; readonly longest: Duration };

/**
 * The response header that tells a session its charter changed, with the
 * value {@link CHARTER_CHANGED}. A header, not a key of the result: a CLI
 * published before it reads every answer with strict schemas and no header,
 * so a key it does not know would end its every receive.
 */
export const CHARTER_HEADER = "politburo-charter";

/** The value of {@link CHARTER_HEADER} on an answer to a session whose charter changed. */
export const CHARTER_CHANGED = "changed";

/**
 * The value of {@link CHARTER_HEADER} on a request whose client reads that
 * header in the answer. A receive answers such a client at once when it is
 * told, rather than holding: a client that does not read it would never
 * fetch the new charter, so every receive it made would be answered at once.
 */
export const CHARTER_READS = "reads";

/** A fetch asks for the workspace sequence of the handover it receives. */
export const HANDOVER_HEADER = "politburo-handover";
export const HANDOVER_READS = "reads";

/**
 * The header that tells a session its position drains, so it is to hand
 * over: on a request, with the value {@link DRAIN_READS}, it says the client
 * reads it; on the answer, with the value {@link DRAIN_TOLD}. A request
 * without it is served as before, with no such header, since a client that
 * does not read it would be told nothing by it (23 Dec 2026, #257).
 */
export const DRAIN_HEADER = "politburo-drain";

/** The value of {@link DRAIN_HEADER} on a request whose client reads that header in the answer. */
export const DRAIN_READS = "reads";

/** The value of {@link DRAIN_HEADER} on an answer to a session whose position drains. */
export const DRAIN_TOLD = "hand-over";

/**
 * The answer header that tells a draining session the last instant its drain
 * may run, in milliseconds since the epoch, beside {@link DRAIN_HEADER} and
 * only where that header is sent and the drain's apply gave a limit. A header
 * of its own, since CLIs from #257 compare the drain header's value whole,
 * and a released CLI passes over a header it does not name (25 Dec 2026, #362).
 */
export const DRAIN_ENDS_BY_HEADER = "politburo-drain-ends-by";

/**
 * The answer header that tells a draining session how long its drain has
 * left, in milliseconds, by the server's clock at the moment of the answer,
 * sent with {@link DRAIN_ENDS_BY_HEADER}. A client whose clock is off would
 * misstate the time left from the instant alone; a host serves a held
 * receive afresh when its hold ends, as `Served` asks, so it says what is
 * left then (#362).
 */
export const DRAIN_LEFT_HEADER = "politburo-drain-left";

/**
 * The request header that says the client reads returns, the mail it sent
 * that came back, with the value {@link RETURNS_READS}. A receive and a
 * report-in give returns only to such a request, under keys of their
 * answers, since a CLI published before #205 reads every answer with a
 * strict schema; a request without it is served as before, and a receive's
 * cursor still moves past them (23 Dec 2026, #259).
 */
export const RETURNS_HEADER = "politburo-returns";

/** The value of {@link RETURNS_HEADER} on a request whose client reads returns. */
export const RETURNS_READS = "reads";

/** A client that reads the original count of other recipients asks for it with this header. */
export const MULTICAST_HEADER = "politburo-multicast";
export const MULTICAST_READS = "reads";

/**
 * The request header that says the client reads the names of the parties to
 * the mail it reads, with the value {@link NAMES_READS}. A fetch gives a
 * position sender's key only to such a request, under a key of its answer's
 * sender, since a CLI up to 0.5.0 reads it with a strict schema; a request
 * without it is served as before (25 Dec 2026, #348).
 */
export const NAMES_HEADER = "politburo-names";

/** The value of {@link NAMES_HEADER} on a request whose client reads names. */
export const NAMES_READS = "reads";

/**
 * The request header that says the client reads mail sent to one session of
 * a position, with the value {@link SESSIONS_READS} (#360). A fetch of a
 * return is to give the session it was sent to, and whether that session
 * had acked receipt, only to such a request: a CLI that does not read them
 * would print that no session of the position had a message that the
 * session it was sent to acked. A fetch of a message sent to one session
 * says so only to such a request too, under a key a CLI up to 0.5.0 would
 * refuse. The CLI sent it before any server could give such mail, so a CLI
 * released first reads it once a server does (26 Dec 2026, #360 part 5).
 */
export const SESSIONS_HEADER = "politburo-sessions";

/** The value of {@link SESSIONS_HEADER} on a request whose client reads mail sent to one session. */
export const SESSIONS_READS = "reads";

/**
 * The header by which a request says, with the value {@link LIMITS_READS},
 * that its client reads a plan's `limits` change. A plan names that change
 * only to such a request: every released CLI, up to 0.19.0, reads each change with a closed
 * list and would refuse the whole plan, so it is told of every other change
 * and not of the limits, and an apply with its plan's hash goes through as
 * before (27 Dec 2026, #381, step 3).
 */
export const LIMITS_HEADER = "politburo-limits";

/** The value of {@link LIMITS_HEADER} on a request whose client reads a plan's change of limits. */
export const LIMITS_READS = "reads";

/**
 * What a route answers: the `result` to send, the wait to hold first when
 * there is one, whether the calling session is told its charter changed,
 * and whether it is told its position drains.
 */
export type RouteAnswer = {
  readonly result: JsonObject;
  readonly wait?: MailWait;
  readonly charterChanged?: true;
  readonly drainTold?: DrainTold;
};

/** That a session is told its position drains, with the drain's limit, where its apply gave one. */
export type DrainTold = { readonly deadline?: DrainDeadline };

/** A drain's limit as an answer tells it: its last instant, and how long is left at the answer. */
export type DrainDeadline = { readonly endsBy: Instant; readonly left: Duration };

/**
 * One operation, as the boundary serves it. Its refusals are the caller
 * rule's, the route's own and the operation's, so the table of statuses can
 * be checked against every route.
 */
export interface Route<E extends DomainError> {
  /** The name of the rule that works out its caller. */
  readonly caller: CallerName;
  serve(call: {
    readonly operation: string;
    readonly request: Request;
    readonly host: Host;
    readonly context: CallContext;
    /** What the route does with a draining session's token, as the table of routes classes it. */
    readonly drainingSession: DrainingSessionCall;
  }): Promise<Result<RouteAnswer, E | RouteRefusal>>;
}

/** What a route's operation is given: the caller its rule worked out, the parsed input, and the call. */
export type RouteCall<C, I> = {
  /** The route's name, which scopes the command ids it stores. */
  readonly operation: string;
  readonly caller: C;
  readonly input: I;
  readonly context: CallContext;
  /** Whether the request says its client reads {@link CHARTER_HEADER} in the answer. */
  readonly readsCharter: boolean;
  readonly readsHandover: boolean;
  /** Whether the request says, by {@link RETURNS_HEADER}, that its client reads returns. */
  readonly readsReturns: boolean;
  readonly readsMulticast: boolean;
  /** Whether the request says, by {@link NAMES_HEADER}, that its client reads the names of the parties to its mail. */
  readonly readsNames: boolean;
  /** Whether the request says, by {@link SESSIONS_HEADER}, that its client reads mail sent to one session. */
  readonly readsSessions: boolean;
  /** Whether the request says, by {@link LIMITS_HEADER}, that its client reads a plan's change of limits. */
  readonly readsLimits: boolean;
  /** The calling session's link, from `SESSION_LINK_HEADER`; absent when the request carries none that checks. */
  readonly sessionLink?: SessionLink;
};

/**
 * A route: who may call it, the schema its body must parse by, the
 * operation, and how the operation's value becomes the answer. `answer` is
 * the one place a `Secret` the operation returns is revealed, into the
 * answer's text.
 */
export function route<C, R extends DomainError, I, O, E extends DomainError>(definition: {
  readonly caller: CallerRule<C, R>;
  readonly input: z.ZodType<I>;
  readonly run: (host: Host, call: RouteCall<C, I>) => Promise<Result<O, E>>;
  readonly answer: (value: O) => JsonObject;
  /**
   * The id the route stores its command under, for a route that changes
   * something: the one its `run` uses. Only a call that a person unknown here
   * sent before, whose outcome is stored under this id, goes on to `run`
   * (#420 part 3c), so a retry is judged as the operation judges any.
   */
  readonly command?: (call: CommandCall<C, I>) => Promise<CommandId>;
  /** The wait the host is to hold before answering, when the value calls for one. */
  readonly wait?: (value: O) => MailWait | undefined;
  /** Whether the value tells the calling session its charter changed. */
  readonly charterChanged?: (value: O) => boolean;
  /**
   * That the route's value ends the calling session's drain, so its answer
   * never tells it to hand over, which it has just done (23 Dec 2026, #258).
   */
  readonly endsDrain?: true;
}): Route<R | E> {
  return {
    caller: definition.caller.name,
    async serve({ operation, request, host, context, drainingSession }) {
      const caller = await definition.caller.resolve({ request, host, context, drainingSession });
      if (!caller.ok) return caller;
      const body = await readJson(request);
      const unknownHere = caller.value.unknownHere === true;
      // A person unknown here learns nothing from how the body is wrong.
      if (!body.ok) return unknownHere ? err({ code: "route_unknown" }) : body;
      const field = holdsStandingInvite(request.headers.get(SESSION_LINK_HEADER) ?? "")
        ? SESSION_LINK_HEADER
        : standingInviteField(operation, body.value);
      if (field !== undefined)
        return unknownHere ? err({ code: "route_unknown" }) : err({ code: "standing_invite_in_text", field });
      const input = definition.input.safeParse(body.value);
      if (!input.success)
        return unknownHere
          ? err({ code: "route_unknown" })
          : err({ code: "request_invalid", path: firstPath(input.error) });
      if (unknownHere) {
        const sentBefore = await storedBefore(host, definition.command, {
          operation,
          caller: caller.value.caller,
          input: input.data,
        });
        if (!sentBefore) return err({ code: "route_unknown" });
      }
      const readsCharter = request.headers.get(CHARTER_HEADER) === CHARTER_READS;
      const readsReturns = request.headers.get(RETURNS_HEADER) === RETURNS_READS;
      const readsNames = request.headers.get(NAMES_HEADER) === NAMES_READS;
      const readsSessions = request.headers.get(SESSIONS_HEADER) === SESSIONS_READS;
      const readsLimits = request.headers.get(LIMITS_HEADER) === LIMITS_READS;
      const link = sessionLinkOf(request);
      const call = {
        operation,
        caller: caller.value.caller,
        input: input.data,
        context,
        readsCharter,
        readsHandover: request.headers.get(HANDOVER_HEADER) === HANDOVER_READS,
        readsReturns,
        readsMulticast: request.headers.get(MULTICAST_HEADER) === MULTICAST_READS,
        readsNames,
        readsSessions,
        readsLimits,
        ...(link === undefined ? {} : { sessionLink: link }),
      };
      const done = await definition.run(host, call);
      if (!done.ok) return done;
      const wait = definition.wait?.(done.value);
      const result = definition.answer(done.value);
      const told = definition.charterChanged?.(done.value) === true ? { charterChanged: true as const } : {};
      // Only a client that says it reads the header is told, by it alone, and never by the answer that ends the drain.
      const { draining } = caller.value;
      const drain =
        draining !== undefined && definition.endsDrain !== true && request.headers.get(DRAIN_HEADER) === DRAIN_READS
          ? { drainTold: drainToldAt(draining.drainEndsBy, context.now) }
          : {};
      return ok(wait === undefined ? { result, ...told, ...drain } : { result, wait, ...told, ...drain });
    },
  };
}

/** What a route's `command` reads of its call. */
export type CommandCall<C, I> = Pick<RouteCall<C, I>, "operation" | "caller" | "input">;

// Whether the route's command, as this call names it, has an outcome stored: a
// call to a route that stores none has none.
async function storedBefore<C, I>(
  host: Host,
  command: ((call: CommandCall<C, I>) => Promise<CommandId>) | undefined,
  call: CommandCall<C, I>,
): Promise<boolean> {
  if (command === undefined) return false;
  const id = await command(call);
  const stored = await host.storage.transaction((tx) => readOutcome(tx, id));
  return stored !== undefined;
}

// The caller rule expires a drain whose limit passed before the call, so a drain still served has
// its limit at or after the call's time, and the time left is never negative.
function drainToldAt(endsBy: Instant | undefined, now: Instant): DrainTold {
  if (endsBy === undefined) return {};
  const left = duration(endsBy - now);
  if (!left.ok) throw new Error(`A drain served at ${now} ended at ${endsBy}`);
  return { deadline: { endsBy, left: left.value } };
}

/**
 * The body as JSON: read up to the bound and no further, decoded as UTF-8,
 * its depth checked, then parsed. The bound is checked on the bytes read,
 * never on a `Content-Length` the caller sets.
 */
async function readJson(
  request: Request,
): Promise<Result<unknown, Exclude<RouteRefusal, { code: "request_invalid" }>>> {
  const bytes = await readBytes(request);
  if (!bytes.ok) return bytes;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.value);
  } catch (error) {
    if (error instanceof TypeError) return err({ code: "request_body_not_json" });
    throw error;
  }
  if (!nestsWithin(text, REQUEST_DEPTH_MAX)) return err({ code: "request_body_too_deep" });
  try {
    return ok(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) return err({ code: "request_body_not_json" });
    throw error;
  }
}

async function readBytes(request: Request): Promise<Result<Uint8Array, { readonly code: "request_body_too_large" }>> {
  if (request.body === null) return ok(new Uint8Array(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    length += read.value.byteLength;
    if (length > REQUEST_BODY_MAX_BYTES) {
      // Stop reading: the rest is never pulled.
      await reader.cancel();
      return err({ code: "request_body_too_large" });
    }
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(bytes);
}

/**
 * Whether the arrays and objects in a JSON text nest no deeper than `max`,
 * counted by a scan of the text, which recurses into nothing. Brackets inside
 * strings are not counted. For a text that is not JSON the answer is only
 * approximate; parsing it then refuses it.
 */
export function nestsWithin(text: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "[" || char === "{") {
      depth += 1;
      if (depth > max) return false;
    } else if (char === "]" || char === "}") {
      depth -= 1;
    }
  }
  return true;
}

// The path of the first issue Zod reports, with the first unknown key named
// in it, since Zod reports unknown keys at the object that holds them.
function firstPath(error: z.ZodError): InputPath {
  const [issue] = error.issues;
  if (issue === undefined) throw new Error("A schema refused an input without an issue");
  const path = issue.path.map((segment) => {
    // JSON has no symbol keys, so a schema over parsed JSON reports none.
    if (typeof segment === "symbol") throw new Error("A request's schema reported a symbol key");
    return segment;
  });
  const [key] = issue.code === "unrecognized_keys" ? issue.keys : [];
  return key === undefined ? path : [...path, key];
}
