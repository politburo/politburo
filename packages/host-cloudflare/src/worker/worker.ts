import { faultResponse, logFault } from "../fault/fault.ts";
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
 * The object answers every request it is given, a fault included. The Worker
 * answers 500 itself only when the object cannot be reached or throws on the
 * way, which the platform reports as a throw from the stub.
 */
export const worker: { fetch(request: Request, env: Cloudflare.Env): Promise<Response> } = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const routed = PATH.exec(url.pathname)?.groups;
    const workspace = routed?.workspace === undefined ? undefined : workspaceId(routed.workspace);
    if (routed?.core === undefined || workspace === undefined || !workspace.ok) return notFound();
    url.pathname = routed.core;
    try {
      return await env.WORKSPACE.getByName(workspace.value).serve(workspace.value, new Request(url, request));
    } catch (error) {
      logFault("the Worker", error);
      return faultResponse();
    }
  },
};

function notFound(): Response {
  return new Response(JSON.stringify({ error: { code: "route_unknown" } }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
}
