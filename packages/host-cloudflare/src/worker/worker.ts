import { serveTree } from "../browser-tree/browser-tree.ts";
import { DirectoryUnavailable } from "../deployment-identity/deployment-identity.ts";
import { serveDeployment } from "../deployment-routes/deployment-routes.ts";
import { directoryMissingFor, withDirectoryMissing } from "../directory-told/directory-told.ts";
import { faultResponse, logFault, logNotice, routeUnknown, unavailableResponse } from "../host-answer/host-answer.ts";
import { hostVersionFor, withHostVersion } from "../host-version/host-version.ts";
import { callObject } from "../object-call/object-call.ts";
import { webOrigin } from "../web-origin/web-origin.ts";
import { managePasskeys } from "../web-view/manage-passkeys.ts";
import { serveSignIn } from "../web-view/sign-in.ts";
import { isWebAsset, serveWebView } from "../web-view/web-view.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";

// The workspace, then the core's own path, which starts at /v1/. What follows
// /v1/ is the core's to judge, so an unknown operation is answered by the core.
const PATH = /^\/w\/(?<workspace>[^/]+)(?<core>\/v1\/.*)$/;

// The deployment's own operations, the directory's (#462 part 2), which the
// Worker serves itself, since they belong to no workspace.
const DEPLOYMENT_PATH = /^\/d\/v1\/(?<operation>[^/]+)$/;

// The API's own prefixes. A path under neither is the web view's (#642).
const API_PATH = /^\/[wd]\//;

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
 *
 * `/d/v1/<operation>` is the deployment's own, the directory's operations,
 * which the Worker serves itself for the owner alone (`serveDeployment`).
 * A path under neither `/w/` nor `/d/` is the web view's, its pages and its
 * bundled assets (`serveWebView`); one it has no route for is still 404
 * `route_unknown`.
 *
 * An answer to the owner says which version of the host gave it, when the
 * deployment names one (`hostVersionFor`). That is judged before the object
 * is called, so a fault met there is logged and answered 500, as the object
 * answers one, with nothing stored. So is whether the owner is told the
 * deployment has no directory (`directoryMissingFor`): the Worker works
 * without the binding, and a request goes on as it did before there was one.
 */
export const worker: { fetch(request: Request, env: Cloudflare.Env): Promise<Response> } = {
  async fetch(request, env) {
    let version: string | undefined;
    let directoryMissing: boolean;
    try {
      if (env.WEB_ORIGIN !== undefined) {
        const url = new URL(request.url);
        const origin = webOrigin(env, url);
        const api = API_PATH.test(url.pathname) || url.pathname === "/sign-in/link";
        if (url.origin === origin && api) return routeUnknown();
        if (url.origin !== origin && !api) {
          if ((request.method !== "GET" && request.method !== "HEAD") || isWebAsset(url.pathname))
            return routeUnknown();
          // A path beginning with // would replace the authority if resolved as a relative URL.
          return new Response(null, {
            status: 302,
            headers: {
              Location: origin + url.pathname + url.search,
              "Cache-Control": "private, no-store",
              "Referrer-Policy": "no-referrer",
            },
          });
        }
      }
      version = await hostVersionFor({ request, env });
      directoryMissing = await directoryMissingFor({ request, env });
    } catch (error) {
      logFault("the Worker", error);
      return faultResponse();
    }
    return withDirectoryMissing(withHostVersion(await route(request, env), version), directoryMissing);
  },
};

async function route(request: Request, env: Cloudflare.Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/workspaces/tree") return serveTree(request, env);
  if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) return serveSignIn(request, env);
  if (
    [
      "/sign-in",
      "/sign-in/link",
      "/workspaces",
      "/sign-in/passkey/form",
      "/sign-in/passkey/options",
      "/sign-in/passkey/complete",
    ].includes(url.pathname)
  )
    return serveSignIn(request, env);
  if (["/passkeys", "/passkeys/options", "/passkeys/register", "/passkeys/remove"].includes(url.pathname))
    return managePasskeys(request, env);
  if (!API_PATH.test(url.pathname)) return serveWebView(request);
  const deployment = DEPLOYMENT_PATH.exec(url.pathname)?.groups?.operation;
  if (deployment !== undefined) {
    // A fault here is the Worker's own, logged and answered as one met before a workspace's object is;
    // a directory that could not answer is a notice and 503, as a workspace's object answers it.
    try {
      return await serveDeployment({ request, env, operation: deployment });
    } catch (error) {
      if (!(error instanceof DirectoryUnavailable)) {
        logFault("the deployment's routes", error);
        return faultResponse();
      }
      logNotice({
        where: "the Worker",
        what: "the deployment's directory could not answer the owner's request",
        error,
        ending: "points_to_readme",
      });
      return unavailableResponse();
    }
  }
  const routed = PATH.exec(url.pathname)?.groups;
  const workspace = routed?.workspace === undefined ? undefined : workspaceId(routed.workspace);
  if (routed?.core === undefined || workspace === undefined || !workspace.ok) return routeUnknown();
  url.pathname = routed.core;
  return callObject({ request, url, stub: () => env.WORKSPACE.getByName(workspace.value), now: () => Date.now() });
}
