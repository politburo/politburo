import { landingPage, PAGE_HEADERS, readTreeQuery, treePage } from "@politburo/web";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { webOrigin } from "../web-origin/web-origin.ts";
import { BUNDLED_ASSETS } from "../web-view/bundled-assets.ts";
import { workspaceId } from "../workspace-id/workspace-id.ts";

function failure(status: number): Response {
  return new Response(null, { status, headers: PAGE_HEADERS });
}

/** One signed-in viewer and one named workspace. Never discover other workspaces here. */
export async function serveTree(request: Request, env: Cloudflare.Env): Promise<Response> {
  try {
    const url = new URL(request.url);
    const origin = webOrigin(env, url);
    if (url.origin !== origin) return failure(403);
    if (request.method !== "GET") return failure(405);
    const workspace = workspaceId(url.searchParams.get("workspace") ?? "");
    const query = readTreeQuery(url.searchParams);
    if (!workspace.ok || !query) return failure(400);
    const cookie = request.headers.get("cookie");
    const assets = { stylesheet: BUNDLED_ASSETS.stylesheet.path, turbo: BUNDLED_ASSETS.turbo.path };
    if (!cookie) return landingPage("signed-out", assets);
    if (!env.DIRECTORY) return failure(503);
    const person = await env.DIRECTORY.getByName(DIRECTORY_NAME).browserViewer(
      new Request(origin, { headers: { cookie } }),
    );
    if (!person) return landingPage("signed-out", assets);
    const tree = await env.WORKSPACE.getByName(workspace.value).treeFor(person, query.scope, query.before);
    if (!tree) return new Response(null, { status: 303, headers: { ...PAGE_HEADERS, Location: "/workspaces" } });
    return treePage({ workspace: workspace.value, tree, ...query }, { ...assets, turbo: BUNDLED_ASSETS.tree.path });
  } catch {
    return failure(503);
  }
}
