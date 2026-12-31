import { BUNDLED_ASSETS } from "../../src/web-view/bundled-assets.ts";

/**
 * Checks the web view of a Worker served at `baseUrl`: its root page names
 * the stylesheet and Turbo at their paths, and each bundled asset is served
 * at its own, with its media type and the text the module holds. Returns
 * what failed, or nothing. The built Worker's test and the packed run use
 * it, so both a build and the package a person installs are seen serving
 * the assets bundled into them (#642).
 */
export async function checkWebView(given: {
  readonly fetch: typeof fetch;
  readonly baseUrl: string;
}): Promise<string | undefined> {
  const page = await given.fetch(new URL("/", given.baseUrl));
  const text = await page.text();
  if (page.status !== 200) return `its page answered ${page.status.toString()}`;
  for (const named of [`href="${BUNDLED_ASSETS.stylesheet.path}"`, `src="${BUNDLED_ASSETS.turbo.path}"`]) {
    if (!text.includes(named)) return `its page does not name ${named}`;
  }
  for (const asset of Object.values(BUNDLED_ASSETS)) {
    const served = await given.fetch(new URL(asset.path, given.baseUrl));
    const body = await served.text();
    const type = served.headers.get("content-type");
    if (served.status !== 200 || type !== asset.type || body !== asset.body) {
      return `${asset.path} answered ${served.status.toString()} ${String(type)}, ${body === asset.body ? "with" : "without"} the text bundled`;
    }
  }
  return undefined;
}
