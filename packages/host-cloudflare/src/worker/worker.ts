import { routeUnknown } from "../host-answer/host-answer.ts";
import { callObject } from "../object-call/object-call.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";

// The workspace, then the core's own path, which starts at /v1/. What follows
// /v1/ is the core's to judge, so an unknown operation is answered by the core.
const PATH = /^\/w\/(?<workspace>[^/]+)(?<core>\/v1\/.*)$/;

/**
 * The Worker: routes `/w/<workspace>/v1/<operation>` to the Durable Object
 * named by the workspace, and passes it the request with its path starting
 * at `/v1`, the query kept. Any other path, and a workspace outside the id
 * syntax, is 404 here, in the core's error envelope, and reaches no object.
 *
 * It reaches the object by `fetch`, so the request's `signal`, which the
 * platform aborts when the client goes away (`enable_request_signal`, the
 * default from the compatibility date 2026-11-17), passes to the object with
 * the request and ends a held receive. RPC cannot carry an `AbortSignal`.
 *
 * The object answers every request it is given, a fault included. A throw
 * from the stub is the platform's: one it marks as safe to retry, such as an
 * object reset while it holds a receive, is asked once more through a new
 * stub, telling the object how much of the caller's wait has gone, and is
 * 503 `host_unavailable` if cut off again; any other is answered 500 here
 * (see `callObject`).
 */
export const worker: { fetch(request: Request, env: Cloudflare.Env): Promise<Response> } = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const routed = PATH.exec(url.pathname)?.groups;
    const workspace = routed?.workspace === undefined ? undefined : workspaceId(routed.workspace);
    if (routed?.core === undefined || workspace === undefined || !workspace.ok) return routeUnknown();
    url.pathname = routed.core;
    return callObject({ request, url, stub: () => env.WORKSPACE.getByName(workspace.value), now: () => Date.now() });
  },
};
