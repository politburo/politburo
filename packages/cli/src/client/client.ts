import {
  CHARTER_CHANGED,
  CHARTER_HEADER,
  CHARTER_READS,
  type DeploymentOperationName,
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
  DRAIN_READS,
  DRAIN_TOLD,
  HANDOVER_HEADER,
  HANDOVER_READS,
  isDeploymentOperation,
  LIMITS_HEADER,
  LIMITS_READS,
  MULTICAST_HEADER,
  MULTICAST_READS,
  NAMES_HEADER,
  NAMES_READS,
  type OperationName,
  RETURNS_HEADER,
  RETURNS_READS,
  SESSION_LINK_HEADER,
  SESSIONS_HEADER,
  SESSIONS_READS,
  Secret,
} from "@politburo/core";
import { z } from "zod";
import type { Server } from "../configuration/configuration.ts";

// The one module that calls the server. It builds the URL from the base and
// the workspace, sends the credential the call needs, and reads the answer
// with the core's own schema, so a change to the protocol fails here as it
// does in the server. What it returns never holds a credential or a request
// body, so no caller can print one by printing a result.

/**
 * The credential a call carries. A session's token and its listener's
 * mailbox token are both `Bearer`; the deployment's owner token is `Owner`,
 * since the HTTP boundary reads every bearer token as an agent's, and a
 * person token is `Person`, which `openOwner` tells from an owner token by its
 * prefix. Report-in takes none: its code is in the body.
 */
export type Credential =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly token: Secret<string> }
  | { readonly kind: "owner"; readonly token: Secret<string> }
  | { readonly kind: "person"; readonly token: Secret<string> };

/**
 * How a call ended.
 *
 * - `ok`: the answer's `result`, read by the operation's schema, `charterChanged` when the server told the calling session its charter changed, and `drainTold` when it told the session its position drains, so it is to hand over, with `drainDeadline` when the drain has a limit and the server said what it is and how long is left by its own clock (#362).
 * - `refused`: an `error` with its code and the refusal's other fields, such as `path` or `current`. A code is always of the core's shape, safe to print as it is; the other fields are the server's text, printed only through `visibleJson`.
 * - `stop`: a refusal with `stop: true`: a later session holds this position, it is retired, by an apply, the end of its drain or the end of its group session, or the deployment's owner closed the workspace, and this session must stop.
 * - `fault`: an answer, with its status, that is not a result or a refusal: the server failed (500 or more), or answered with something the schemas do not read; `reason` says which, never what was sent.
 * - `network`: no answer came: the connection failed or the call timed out.
 */
export type CallResult<T> =
  | {
      readonly kind: "ok";
      readonly value: T;
      readonly charterChanged?: true;
      readonly drainTold?: true;
      readonly drainDeadline?: DrainDeadline;
    }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly code: string;
      readonly fields: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "stop"; readonly code: string }
  | {
      readonly kind: "fault";
      readonly status: number;
      readonly reason: string;
      /**
       * Set when the server said it stored nothing, so a re-run of any command is safe, `apply --fresh` included.
       * {@link callRetrying} keeps it only when every try was so answered: a try before whose answer was lost
       * may have been handled.
       */
      readonly storedNothing?: true;
    }
  | { readonly kind: "network"; readonly reason: string };

/** How long a call may take before it ends as `network`, unless the call says otherwise. */
export const CALL_TIMEOUT_DEFAULT = 30_000;

/** The longest error code the client reads: the core's longest is 36 characters. */
export const ERROR_CODE_MAX_LENGTH = 64;

// An error code has the shape every code of the core and the host has:
// lower-case ASCII letters, digits and underscores. The CLI prints a code as
// it is, in a refusal's line and in a fault's reason, so an answer whose code
// could hold a control character, from a server that is wrong or something
// answering in its place, ends as a fault whose reason does not repeat it.
const errorCode = z.string().regex(new RegExp(`^[a-z0-9_]{1,${ERROR_CODE_MAX_LENGTH}}$`));

// A key the client does not know, in an answer or a refusal, is passed over,
// as the core's answer schemas pass it over inside a result: a server newer
// than this CLI may add one, and a session that has not moved its pin must
// keep reading. A key it needs that is missing or wrong is still a fault.
const refusal = z.object({
  error: z.looseObject({ code: errorCode, stop: z.literal(true).exactOptional() }),
});
const answered = z.object({ result: z.unknown() });

// The host's own code for a call the platform cut off twice, as a restart of
// the workspace's object does: a fault like any of 500 or more, retried and
// waited out as one, with a sentence that says it is passing. It is no
// refusal, so the tables of refusals do not hold it.
const HOST_UNAVAILABLE = "host_unavailable";
const HOST_UNAVAILABLE_SENTENCE = "which the server gives while it restarts; asking again shortly is expected to work";
// The core's 503s that store nothing, each while the host cannot judge a standing: an apply by anyone but an owner
// of the topology, whether it was applied or not, while it cannot tell who may start one (#420), and a plan or an
// apply that raises a limit on sending while it cannot tell whether this workspace may (#470). The same command
// asked again goes through once the host can tell, and a new one is no second apply.
const PASSING: Readonly<Record<string, string>> = {
  topology_start_unknown: "which the server gives while it cannot tell whether you may start a topology",
  limit_raise_unknown:
    "which the server gives while it cannot tell whether this workspace may raise a limit on sending above its default, as the file does; a file that raises none goes on meanwhile",
};
// Said only of a fault whose every try was so answered: after a try whose answer was lost, that try may have been
// handled, and asking again may meet what it did.
const STORED_NOTHING_TAIL = "; this answer stored nothing, and asking again shortly is expected to work";

/**
 * POSTs one call, as JSON, to `{base}/w/{workspace}/v1/{operation}`, or to
 * `{base}/d/v1/{operation}` for one of the deployment's own, and reads its answer.
 */
export async function call<T>(request: {
  readonly server: Server;
  readonly operation: OperationName | DeploymentOperationName;
  readonly body: object;
  readonly credential: Credential;
  /** The schema the answer's `result` is read by: one of the core's exported answer schemas. */
  readonly answer: z.ZodType<T>;
  readonly timeout?: number;
  /** Ends the call early, as `network`, when it aborts: `listen` gives the interrupt. */
  readonly signal?: AbortSignal;
}): Promise<CallResult<T>> {
  const { server, operation, body, credential, answer } = request;
  // Says this CLI reads the charter header, so a receive that tells it is
  // answered at once, the drain header, and returns, which a receive and a
  // report-in give only to a client that says it reads them, names, which
  // a fetch gives only to such a client too, and mail sent to one session,
  // whose return a fetch is to tell only such a client of (#360). A server
  // from before a header does not know it and answers as before.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    [CHARTER_HEADER]: CHARTER_READS,
    ...(operation === "fetch_charter" ? { [HANDOVER_HEADER]: HANDOVER_READS } : {}),
    [DRAIN_HEADER]: DRAIN_READS,
    [MULTICAST_HEADER]: MULTICAST_READS,
    [RETURNS_HEADER]: RETURNS_READS,
    [NAMES_HEADER]: NAMES_READS,
    [SESSIONS_HEADER]: SESSIONS_READS,
    [LIMITS_HEADER]: LIMITS_READS,
  };
  if (credential.kind === "bearer") headers.authorization = `Bearer ${credential.token.reveal()}`;
  if (credential.kind === "owner") headers.authorization = `Owner ${credential.token.reveal()}`;
  if (credential.kind === "person") headers.authorization = `Person ${credential.token.reveal()}`;
  // A session's own web address, in a header a server from before #309 passes over, as it would a new field it
  // refused; a person's call carries none, since it is no session's.
  const byPerson = credential.kind === "owner" || credential.kind === "person";
  if (server.link !== undefined && !byPerson) headers[SESSION_LINK_HEADER] = server.link;
  let response: Response;
  let text: string;
  try {
    const path = isDeploymentOperation(operation) ? `/d/v1/${operation}` : `/w/${server.workspace}/v1/${operation}`;
    response = await fetch(`${server.base}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([
        AbortSignal.timeout(request.timeout ?? CALL_TIMEOUT_DEFAULT),
        ...(request.signal === undefined ? [] : [request.signal]),
      ]),
      // A redirect is never followed: on a 307 or 308 fetch would send the body,
      // which can hold a code, to wherever it points, another origin included.
      redirect: "manual",
    });
    text = await response.text();
  } catch (error) {
    return { kind: "network", reason: networkReason(error) };
  }
  const { status } = response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "fault", status, reason: `the server answered ${status} with a body that is not JSON` };
  }
  if (status === 200) {
    const envelope = answered.safeParse(parsed);
    const result = envelope.success ? answer.safeParse(envelope.data.result) : undefined;
    if (result?.success !== true) {
      return { kind: "fault", status, reason: "the server's answer is not one this command reads" };
    }
    // A header, not a key of the result: a CLI published before it reads results with strict schemas.
    const told = response.headers.get(CHARTER_HEADER) === CHARTER_CHANGED ? { charterChanged: true as const } : {};
    const drain = response.headers.get(DRAIN_HEADER) === DRAIN_TOLD ? drainToldBy(response.headers) : {};
    return { kind: "ok", value: result.data, ...told, ...drain };
  }
  const refused = refusal.safeParse(parsed);
  if (!refused.success || status < 400) {
    return { kind: "fault", status, reason: `the server answered ${status} with no error this command reads` };
  }
  const { code, stop, ...fields } = refused.data.error;
  if (status >= 500) {
    return Object.hasOwn(PASSING, code)
      ? {
          kind: "fault",
          status,
          reason: `${faultReason(status, code)}${STORED_NOTHING_TAIL}`,
          storedNothing: true,
        }
      : { kind: "fault", status, reason: faultReason(status, code) };
  }
  if (stop === true) return { kind: "stop", code };
  return { kind: "refused", status, code, fields };
}

/** A drain's limit as the server told it: its last instant, and the time left by the server's clock at its answer. */
export type DrainDeadline = { readonly endsBy: number; readonly left: number };

// The drain the server told, with its limit when both of the limit's headers read as whole milliseconds. A header
// that does not read drops the limit and keeps the drain, so a bad value never stops a session from handing over.
function drainToldBy(headers: Headers): { readonly drainTold: true; readonly drainDeadline?: DrainDeadline } {
  const endsBy = milliseconds(headers.get(DRAIN_ENDS_BY_HEADER));
  const left = milliseconds(headers.get(DRAIN_LEFT_HEADER));
  return endsBy === undefined || left === undefined
    ? { drainTold: true }
    : { drainTold: true, drainDeadline: { endsBy, left } };
}

// A header's whole milliseconds: digits alone, with no sign, space or leading zero, within what a number holds exactly.
function milliseconds(value: string | null): number | undefined {
  if (value === null || !/^(?:0|[1-9][0-9]*)$/.test(value)) return undefined;
  const read = Number(value);
  return Number.isSafeInteger(read) ? read : undefined;
}

// A server's failure in words: its status and code, and for the host's
// `host_unavailable` and each of the core's `PASSING`, that it is passing.
function faultReason(status: number, code: string): string {
  const sentence =
    code === HOST_UNAVAILABLE ? HOST_UNAVAILABLE_SENTENCE : Object.hasOwn(PASSING, code) ? PASSING[code] : undefined;
  return `the server answered ${status} ${code}${sentence === undefined ? "" : `, ${sentence}`}`;
}

// What went wrong on the way, from the error's name or its cause's code:
// never its message, which could one day hold what was sent.
function networkReason(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return "the call timed out";
  }
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : undefined;
  return code === undefined ? "the server could not be reached" : `the server could not be reached (${code})`;
}

/** The wait before each attempt after the first, in milliseconds: a call is made at most three times. */
export const RETRY_WAITS: readonly number[] = [1_000, 3_000];

/**
 * {@link call}, made again after a network failure or a fault answered 500
 * or more, once after each of {@link RETRY_WAITS}, with the same body, so a
 * changing call keeps its command id and a retry the server already handled
 * returns the first answer. Nothing else is retried: a result, a refusal, a
 * stop, and a fault under 500, such as a page from the wrong server, which
 * asking again would not change.
 */
export async function callRetrying<T>(
  request: Parameters<typeof call<T>>[0],
  wait: (milliseconds: number) => Promise<void>,
): Promise<CallResult<T>> {
  let result = await call(request);
  // Whether every try so far was answered that nothing was stored. One that
  // was not, such as an answer lost on the way, may have been handled.
  let storedNothing = storedNothingIn(result);
  for (const milliseconds of RETRY_WAITS) {
    if (!retryable(result)) return result;
    await wait(milliseconds);
    result = await call(request);
    storedNothing = storedNothing && storedNothingIn(result);
  }
  return result.kind === "fault" && result.storedNothing === true && !storedNothing
    ? { kind: "fault", status: result.status, reason: result.reason.slice(0, -STORED_NOTHING_TAIL.length) }
    : result;
}

function storedNothingIn(result: CallResult<unknown>): boolean {
  return result.kind === "fault" && result.storedNothing === true;
}

function retryable(result: CallResult<unknown>): boolean {
  return result.kind === "network" || (result.kind === "fault" && result.status >= 500);
}

/** This endpoint takes an empty POST and returns only a short-lived path. */
export async function browserLink(
  origin: string,
  credential: Extract<Credential, { kind: "owner" | "person" }>,
): Promise<Secret<string> | "refused" | "fault"> {
  try {
    const response = await fetch(`${origin}/sign-in/link`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(CALL_TIMEOUT_DEFAULT),
      headers: { authorization: `${credential.kind === "owner" ? "Owner" : "Person"} ${credential.token.reveal()}` },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status === 401 || response.status === 403 ? "refused" : "fault";
    }
    const reader = response.body?.getReader();
    if (!reader) return "fault";
    const bytes = new Uint8Array(512);
    let offset = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.length > bytes.length) {
        await reader.cancel();
        return "fault";
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    const data: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, offset)));
    const answer = z.strictObject({ path: z.string().regex(/^\/sign-in\?token=[A-Za-z0-9]{32}$/) }).safeParse(data);
    if (!answer.success || answer.data.path.includes(credential.token.reveal())) return "fault";
    return new Secret(origin + answer.data.path);
  } catch {
    return "fault";
  }
}
