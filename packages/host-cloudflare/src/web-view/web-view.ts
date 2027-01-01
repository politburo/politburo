import { webApp } from "@politburo/web";
import { routeUnknown } from "../host-answer/host-answer.ts";
import { BUNDLED_ASSETS, type BundledAsset } from "./bundled-assets.ts";

// Each path names its content's hash, so a browser may keep an asset for good:
// a changed asset is served at a new path, which the next page names.
const PUBLIC_CACHE = "public, max-age=31536000, immutable";

const ASSETS: ReadonlyMap<string, BundledAsset> = new Map(
  Object.values(BUNDLED_ASSETS).map((asset) => [asset.path, asset]),
);

/** Assets are served only at the web address and never redirected. */
export function isWebAsset(path: string): boolean {
  return ASSETS.has(path);
}

// The web view holds nothing between requests, so one app serves them all.
const WEB = webApp({
  assetPaths: {
    passkeys: BUNDLED_ASSETS.passkeys.path,
    stylesheet: BUNDLED_ASSETS.stylesheet.path,
    turbo: BUNDLED_ASSETS.turbo.path,
  },
  notFound: routeUnknown,
});

/**
 * Answers a request that is neither a workspace's nor the deployment's own:
 * a bundled asset at its path, to a GET or HEAD, and anything else through
 * the web view, which leaves a path it has no route for to the host's own
 * 404, as such a path was answered before there was a web view.
 */
export async function serveWebView(request: Request): Promise<Response> {
  const asset = ASSETS.get(new URL(request.url).pathname);
  if (asset !== undefined && (request.method === "GET" || request.method === "HEAD")) {
    // The Worker adds owner-only headers after routing. A public response
    // could let a shared cache replay them even with Authorization present.
    const cache = request.headers.has("authorization") ? "private, no-store" : PUBLIC_CACHE;
    return new Response(request.method === "HEAD" ? null : asset.body, {
      headers: { "X-Content-Type-Options": "nosniff", "Cache-Control": cache, "Content-Type": asset.type },
    });
  }
  return WEB.fetch(request);
}
