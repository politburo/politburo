import { landingPage, PAGE_HEADERS } from "@politburo/web";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { webOrigin } from "../web-origin/web-origin.ts";
import { BUNDLED_ASSETS } from "../web-view/bundled-assets.ts";

const assets = { stylesheet: BUNDLED_ASSETS.stylesheet.path, turbo: BUNDLED_ASSETS.turbo.path };
function failure(status: number): Response {
  return new Response(null, { status, headers: PAGE_HEADERS });
}

/** One signed-in viewer and one named workspace. Never discover other workspaces here. */
export async function serveTree(request: Request, env: Cloudflare.Env): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.origin !== webOrigin(env, url)) return failure(403);
    if (request.method !== "GET" && request.method !== "POST") return failure(405);
    if (request.method === "POST" && !url.searchParams.has("position")) return failure(405);
    if (request.method === "POST" && request.headers.get("origin") !== url.origin) return failure(403);
    if (!request.headers.get("cookie")) return landingPage("signed-out", assets);
    if (!env.DIRECTORY) return failure(503);
    return await env.DIRECTORY.getByName(DIRECTORY_NAME).browserTree(request);
  } catch {
    return failure(503);
  }
}
