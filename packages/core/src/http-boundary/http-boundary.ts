import type { CallContext } from "../handler/call-context.ts";
import type { Host } from "../host/host.ts";
import type { DrainingSessionCall } from "../http-caller/http-caller.ts";
import { DRAINING_SESSION_CALLS, OPERATIONS, type OperationRefusal } from "../http-operations/http-operations.ts";
import {
  CHARTER_CHANGED,
  CHARTER_HEADER,
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
  DRAIN_TOLD,
  type MailWait,
  type Route,
} from "../http-route/http-route.ts";
import type { DomainError } from "../result/result.ts";

// The way in over HTTP. A host routes a request to its workspace, opens the
// workspace and passes the request here with the call's context; the answer
// is a Response, and beside it, for a receive that asked to wait and found
// nothing, the wait the host is to hold before giving it. One route per
// operation, `POST /v1/<operation>`, a JSON body in, and `{ "result": … }`
// or `{ "error": { "code": … } }` out. A fault, a bug or corruption, throws
// out of this function and the host answers 500; nothing a caller can send
// reaches a throw.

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
  | { readonly code: "request_content_type_unsupported" }
  /**
   * A host's answer to a person's first apply in a name nobody has opened,
   * before the core is called (#470 part 5): the person has made as many
   * workspaces as the deployment's owner allows them. Nothing was written.
   */
  | { readonly code: "workspace_allowance_reached" }
  /**
   * A host's answer to a person's first apply in a name nobody has opened,
   * before the core is called (#470 part 5): someone else holds the name, by
   * a workspace opened there or a claim still held. Nothing was written.
   */
  | { readonly code: "workspace_name_taken" };

/** Every code an answer over HTTP can carry. */
export type RefusalCode = BoundaryRefusal["code"] | OperationRefusal["code"];

/** The statuses a refusal is answered with. */
export type RefusalStatus = 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 422 | 429 | 503;

/**
 * How one refusal is answered: its status, and whether it tells a session
 * to stop, because a later session holds its position, its position is
 * retired, by an apply or the end of its drain, or the deployment's owner
 * closed the workspace.
 * A client tests `error.stop`, which is present and true only then.
 */
export type RefusalAnswer = { readonly status: RefusalStatus; readonly stop?: true };

/**
 * Every refusal's answer, one per code. The status follows the kind of
 * refusal: 400 a request that does not parse, 401 no caller or a credential
 * that does not check, 403 a caller that may not, 404 what the caller cannot
 * see, 405 a method the route does not take, 409 a state that refuses the
 * change, 413 too large, 415 a body not declared JSON, 422 content the core
 * refuses, 429 a send at one of the limits on sending, 503 a refusal that
 * passes, which the host cannot judge now. A code missing here fails to
 * compile.
 */
export const REFUSALS: Readonly<Record<RefusalCode, RefusalAnswer>> = {
  route_unknown: { status: 404 },
  workspace_allowance_reached: { status: 403 },
  workspace_name_taken: { status: 409 },
  method_not_allowed: { status: 405 },
  request_content_type_unsupported: { status: 415 },
  request_body_too_large: { status: 413 },
  request_body_too_deep: { status: 413 },
  request_body_not_json: { status: 400 },
  request_invalid: { status: 400 },
  standing_invite_in_text: { status: 400 },
  caller_unidentified: { status: 401 },
  caller_not_allowed: { status: 403 },
  session_token_invalid: { status: 401 },
  session_replaced: { status: 401, stop: true },
  session_position_retired: { status: 409, stop: true },
  mailbox_token_invalid: { status: 401 },
  topology_invalid: { status: 422 },
  topology_not_owner: { status: 403 },
  topology_name_taken: { status: 403 },
  topology_start_unknown: { status: 503 },
  topology_version_conflict: { status: 409 },
  topology_version_moved: { status: 409 },
  topology_reapply_not_supported: { status: 409 },
  topology_name_mismatch: { status: 422 },
  topology_plan_stale: { status: 409 },
  topology_plan_not_owner: { status: 403 },
  topology_terminate_not_removed: { status: 422 },
  group_unknown: { status: 404 },
  group_joins_closed: { status: 409 },
  group_full: { status: 409 },
  position_names_exhausted: { status: 409 },
  position_in_group: { status: 409 },
  client_too_old_for_group: { status: 409 },
  group_not_empty: { status: 409 },
  group_draining: { status: 409 },
  group_role_changed: { status: 409 },
  topology_too_large: { status: 422 },
  topology_drain_limit_unused: { status: 422 },
  limit_not_yours_to_raise: { status: 403 },
  limit_raise_unknown: { status: 503 },
  enrolment_code_not_owner: { status: 403 },
  position_unknown: { status: 404 },
  position_retired: { status: 409 },
  position_not_draining: { status: 409 },
  position_not_in_group: { status: 409 },
  hand_over_session_not_current: { status: 401, stop: true },
  drain_end_not_owner: { status: 403 },
  enrolment_code_lifetime_out_of_range: { status: 422 },
  enrolment_code_invalid: { status: 401 },
  enrolment_code_used: { status: 409 },
  enrolment_code_position_retired: { status: 409 },
  enrolment_code_expired: { status: 401 },
  role_invite_not_owner: { status: 403 },
  role_unknown: { status: 404 },
  role_invite_uses_out_of_range: { status: 422 },
  role_invite_lifetime_out_of_range: { status: 422 },
  role_invite_invalid: { status: 401 },
  role_invite_used: { status: 409 },
  role_invite_expired: { status: 401 },
  role_invite_outdated: { status: 409 },
  role_invite_no_position: { status: 409 },
  standing_invite_not_owner: { status: 403 },
  standing_invite_list_not_owner: { status: 403 },
  standing_invite_already_replaced: { status: 409 },
  standing_invite_replacement_elsewhere: { status: 422 },
  // No longer decided (#493): an outcome stored before still answers as it did.
  standing_invite_replacement_not_built: { status: 422 },
  standing_invite_positions_left_out: { status: 409 },
  standing_invite_seats_held: { status: 409 },
  standing_invite_seats_out_of_range: { status: 422 },
  standing_invite_lifetime_out_of_range: { status: 422 },
  standing_invite_unknown: { status: 404 },
  standing_invite_already_revoked: { status: 409 },
  standing_invite_invalid: { status: 401 },
  standing_invite_revoked: { status: 401 },
  standing_invite_expired: { status: 401 },
  standing_invite_issuer_gone: { status: 401 },
  standing_invite_already_joined: { status: 409 },
  standing_invite_outdated: { status: 409 },
  standing_invite_direct_not_allowed: { status: 403 },
  standing_invite_no_position: { status: 409 },
  standing_invite_join_lapsed: { status: 409 },
  role_binding_not_owner: { status: 403 },
  role_binding_person_invalid: { status: 422 },
  role_binding_already_bound: { status: 409 },
  role_binding_not_bound: { status: 409 },
  role_binding_limit_reached: { status: 409 },
  role_binding_last_owner: { status: 409 },
  message_sender_unknown: { status: 404 },
  message_sender_not_current: { status: 401, stop: true },
  charter_session_not_current: { status: 401, stop: true },
  message_sender_earlier_session: { status: 409 },
  message_recipient_unknown: { status: 404 },
  message_recipient_retired: { status: 409 },
  message_recipient_session_not_current: { status: 409 },
  position_draining: { status: 409 },
  send_not_authorised: { status: 403 },
  reply_to_person: { status: 403 },
  reply_target_mismatch: { status: 409 },
  message_selection_invalid: { status: 422 },
  message_selection_stale: { status: 409 },
  message_too_many_recipients: { status: 422 },
  send_request_changed: { status: 409 },
  message_body_empty: { status: 422 },
  message_body_too_large: { status: 413 },
  message_body_invalid: { status: 422 },
  message_reference_invalid: { status: 422 },
  send_limit_reached: { status: 429 },
  mailbox_unknown: { status: 404 },
  mailbox_session_not_current: { status: 401, stop: true },
  receive_cursor_invalid: { status: 400 },
  delivery_collection_expired: { status: 409 },
  delivery_unknown: { status: 404 },
  delivery_not_handed_over: { status: 409 },
  delivery_receipt_already_acked: { status: 409 },
  delivery_receipt_not_acked: { status: 409 },
  delivery_processing_already_acked: { status: 409 },
  position_list_not_owner: { status: 403 },
  position_list_session_unknown: { status: 404 },
  workspace_closed: { status: 403, stop: true },
  workspace_already_closed: { status: 409 },
  workspace_already_open: { status: 409 },
};

const PATH = /^\/v1\/(?<operation>[a-z_]+)$/;

/**
 * What the boundary gives the host for one request: the response, and, for a
 * receive that asked to wait and found nothing, the wait to hold before
 * sending it. A host that holds it waits for the notice for `wait.position`'s
 * mail (see `Notify`), at most `wait.longest` and no longer than its own
 * limit; at the notice it serves the same request again, as a new call with
 * a new context, and sends that answer instead, and when the wait runs out it
 * serves it a last time and sends that answer, so what the answer says is
 * true when it is sent, a draining session's time left among it (#362).
 * Serving reads the request's
 * body, so the host serves a `clone()` it took before the first serve, or a
 * request it builds afresh, never the one already served. A host that offers no waiting
 * receive sends `response` at once, which is a correct answer: the wait asked
 * for is the longest, and a host may answer sooner.
 *
 * The host learns the position from `wait` and never from the body. It takes
 * its hold on the next notice before it serves the request again, so a
 * notice that comes while the core answers is not missed: serving first only
 * tells it which position to hold for.
 */
export type Served = { readonly response: Response; readonly wait?: MailWait };

/**
 * Answers one HTTP request to a workspace: finds the operation its path
 * names, checks the method and that the body is declared JSON, works out
 * its caller, reads and parses its body, runs the operation and answers
 * with its result or its refusal. The host must have opened the workspace
 * first.
 *
 * Throws on a fault: a bug, corrupt storage or a host that breaks its
 * contracts, such as one with no credential key. The host answers 500.
 */
export function serveHttp(call: {
  readonly request: Request;
  readonly host: Host;
  readonly context: CallContext;
}): Promise<Served> {
  return serveRoutes({ routes: OPERATIONS, drainingSession: DRAINING_SESSION_CALLS }, call);
}

/**
 * {@link serveHttp} over any table of routes, with what each does with a
 * draining session's token, so a test can serve a route of its own. The
 * table's own refusals must be in {@link REFUSALS}.
 */
export async function serveRoutes<Name extends string>(
  table: {
    readonly routes: { readonly [Each in Name]: Route<DomainError & { readonly code: RefusalCode }> };
    readonly drainingSession: { readonly [Each in Name]: DrainingSessionCall };
  },
  call: { readonly request: Request; readonly host: Host; readonly context: CallContext },
): Promise<Served> {
  const { request, host, context } = call;
  const routes: { readonly [operation: string]: Route<DomainError & { readonly code: RefusalCode }> } = table.routes;
  const classes: { readonly [operation: string]: DrainingSessionCall } = table.drainingSession;
  const operation = PATH.exec(new URL(request.url).pathname)?.groups?.operation;
  // Own keys only: a path such as /v1/constructor names nothing.
  const found = operation === undefined || !Object.hasOwn(routes, operation) ? undefined : routes[operation];
  if (operation === undefined || found === undefined) return refused({ code: "route_unknown" });
  if (request.method !== "POST") return refused({ code: "method_not_allowed" });
  if (!isJson(request.headers.get("content-type"))) return refused({ code: "request_content_type_unsupported" });
  const drainingSession = Object.hasOwn(classes, operation) ? classes[operation] : undefined;
  // The table's type gives every route a class, so a route without one is a bug in the table.
  if (drainingSession === undefined) throw new Error(`The route ${operation} has no class for a draining session`);
  const done = await found.serve({ operation, request, host, context, drainingSession });
  if (!done.ok) return refused(done.error);
  const headers: Readonly<Record<string, string>> = {
    ...(done.value.charterChanged === true ? { [CHARTER_HEADER]: CHARTER_CHANGED } : {}),
    ...(done.value.drainTold === undefined ? {} : { [DRAIN_HEADER]: DRAIN_TOLD }),
    ...(done.value.drainTold?.deadline === undefined
      ? {}
      : {
          [DRAIN_ENDS_BY_HEADER]: String(done.value.drainTold.deadline.endsBy),
          [DRAIN_LEFT_HEADER]: String(done.value.drainTold.deadline.left),
        }),
  };
  const response = answer({ status: 200, body: { result: done.value.result }, headers });
  return done.value.wait === undefined ? { response } : { response, wait: done.value.wait };
}

// The media type, without its parameters, in any case: `application/json; charset=utf-8` is JSON.
function isJson(contentType: string | null): boolean {
  return contentType?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function refused(error: DomainError & { readonly code: RefusalCode }): Served {
  const { status, stop } = REFUSALS[error.code];
  // A 405 names the methods the route takes, as HTTP asks.
  const allow: Readonly<Record<string, string>> = status === 405 ? { allow: "POST" } : {};
  return { response: answer({ status, body: { error: stop === true ? { ...error, stop } : error }, headers: allow }) };
}

function answer(answered: {
  readonly status: number;
  readonly body: object;
  readonly headers?: Readonly<Record<string, string>>;
}): Response {
  const { status, body, headers } = answered;
  return new Response(JSON.stringify(body), { status, headers: { ...headers, "content-type": "application/json" } });
}
