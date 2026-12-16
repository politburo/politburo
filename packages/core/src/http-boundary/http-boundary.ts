import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import { OPERATIONS, type OperationRefusal } from "../http-operations/http-operations.ts";
import type { Route } from "../http-route/http-route.ts";
import type { DomainError } from "../result/result.ts";

// The way in over HTTP. A host routes a request to its workspace, opens the
// workspace and passes the request here with the call's context; the answer
// is a Response. One route per operation, `POST /v1/<operation>`, a JSON
// body in, and `{ "result": … }` or `{ "error": { "code": … } }` out. A
// fault, a bug or corruption, throws out of this function and the host
// answers 500; nothing a caller can send reaches a throw.

/** What the boundary refuses before it finds a route. */
export type BoundaryRefusal =
  /** No operation has this path. */
  | { readonly code: "route_unknown" }
  /** The path names an operation, but the method is not POST. */
  | { readonly code: "method_not_allowed" }
  /**
   * The body is not declared `application/json`. Refused so that a page on
   * another site cannot send a person's browser, with its sign-in cookie,
   * as a plain form or text POST, which a browser sends without asking the
   * workspace first.
   */
  | { readonly code: "request_content_type_unsupported" };

/** Every code an answer over HTTP can carry. */
export type RefusalCode = BoundaryRefusal["code"] | OperationRefusal["code"];

/** The statuses a refusal is answered with. */
export type RefusalStatus = 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 422;

/**
 * How one refusal is answered: its status, and whether it tells a session
 * to stop, because a later session holds its position. A client tests
 * `error.stop`, which is present and true only then.
 */
export type RefusalAnswer = { readonly status: RefusalStatus; readonly stop?: true };

/**
 * Every refusal's answer, one per code. The status follows the kind of
 * refusal: 400 a request that does not parse, 401 no caller or a credential
 * that does not check, 403 a caller that may not, 404 what the caller cannot
 * see, 405 a method the route does not take, 409 a state that refuses the
 * change, 413 too large, 415 a body not declared JSON, 422 content the core
 * refuses. A code missing here
 * fails to compile.
 */
export const REFUSALS: Readonly<Record<RefusalCode, RefusalAnswer>> = {
  route_unknown: { status: 404 },
  method_not_allowed: { status: 405 },
  request_content_type_unsupported: { status: 415 },
  request_body_too_large: { status: 413 },
  request_body_too_deep: { status: 413 },
  request_body_not_json: { status: 400 },
  request_invalid: { status: 400 },
  caller_unidentified: { status: 401 },
  caller_not_allowed: { status: 403 },
  session_token_invalid: { status: 401 },
  session_replaced: { status: 401, stop: true },
  topology_invalid: { status: 422 },
  topology_not_owner: { status: 403 },
  topology_version_conflict: { status: 409 },
  topology_reapply_not_supported: { status: 409 },
  topology_name_mismatch: { status: 422 },
  enrolment_code_not_owner: { status: 403 },
  position_unknown: { status: 404 },
  enrolment_code_lifetime_out_of_range: { status: 422 },
  enrolment_code_invalid: { status: 401 },
  enrolment_code_used: { status: 409 },
  enrolment_code_expired: { status: 401 },
};

const PATH = /^\/v1\/(?<operation>[a-z_]+)$/;

/**
 * Answers one HTTP request to a workspace: finds the operation its path
 * names, checks the method and that the body is declared JSON, works out its caller, reads and parses its body, runs the operation
 * and answers with its result or its refusal. The host must have opened the
 * workspace first.
 *
 * Throws on a fault: a bug, corrupt storage or a host that breaks its
 * contracts, such as one with no credential key. The host answers 500.
 */
export function serveHttp(call: {
  readonly request: Request;
  readonly host: Host;
  readonly context: CallContext;
}): Promise<Response> {
  return serveRoutes(OPERATIONS, call);
}

/**
 * {@link serveHttp} over any table of routes, so a test can serve a route of
 * its own. The table's own refusals must be in {@link REFUSALS}.
 */
export async function serveRoutes(
  routes: { readonly [operation: string]: Route<DomainError & { readonly code: RefusalCode }> },
  call: { readonly request: Request; readonly host: Host; readonly context: CallContext },
): Promise<Response> {
  const { request, host, context } = call;
  const operation = PATH.exec(new URL(request.url).pathname)?.groups?.operation;
  // Own keys only: a path such as /v1/constructor names nothing.
  const found = operation === undefined || !Object.hasOwn(routes, operation) ? undefined : routes[operation];
  if (operation === undefined || found === undefined) return refused({ code: "route_unknown" });
  if (request.method !== "POST") return refused({ code: "method_not_allowed" });
  if (!isJson(request.headers.get("content-type"))) return refused({ code: "request_content_type_unsupported" });
  const done = await found.serve({ operation, request, host, context });
  return done.ok ? answer({ status: 200, body: { result: done.value } }) : refused(done.error);
}

// The media type, without its parameters, in any case: `application/json; charset=utf-8` is JSON.
function isJson(contentType: string | null): boolean {
  return contentType?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function refused(error: DomainError & { readonly code: RefusalCode }): Response {
  const { status, stop } = REFUSALS[error.code];
  // A 405 names the methods the route takes, as HTTP asks.
  const allow: Readonly<Record<string, string>> = status === 405 ? { allow: "POST" } : {};
  return answer({ status, body: { error: stop === true ? { ...error, stop } : error }, headers: allow });
}

function answer(answered: {
  readonly status: number;
  readonly body: object;
  readonly headers?: Readonly<Record<string, string>>;
}): Response {
  const { status, body, headers } = answered;
  return new Response(JSON.stringify(body), { status, headers: { ...headers, "content-type": "application/json" } });
}
