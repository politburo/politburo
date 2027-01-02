import { Hono } from "hono";
import { landingPage } from "../welcome/welcome-route.tsx";
import { PAGE_HEADERS } from "./page-headers.ts";

/** Where the host serves each bundled asset a page names: same-origin paths, which the host chooses. */
export type AssetPaths = {
  readonly stylesheet: string;
  readonly turbo: string;
  readonly inbox?: string;
  readonly tree?: string;
  readonly passkeys?: string;
};

/**
 * What a host gives the web view. The host bundles and serves the assets,
 * so it says where they are; a route that needs the workspaces will take an
 * interface to the operations here too. Through it this package imports no
 * platform code.
 */
export interface WebHost {
  readonly assetPaths: AssetPaths;
  /** The answer to a path the web view has no route for, which the host keeps as its own. */
  notFound(): Response;
}

/** The web view's routes, for a host to mount. Every answer carries the page headers of Browser boundaries. */
export function webApp(host: WebHost): Hono {
  const app = new Hono();
  app.use(async (context, next) => {
    await next();
    for (const [name, value] of Object.entries(PAGE_HEADERS)) context.header(name, value);
  });
  app.get("/", () => landingPage("landing", host.assetPaths));
  app.notFound(() => host.notFound());
  return app;
}
