import { Hono } from "hono";
import { welcomeRoute } from "../welcome/welcome-route.tsx";

/**
 * The web view's routes, for a host to mount. A route that needs the
 * workspaces will take an interface to the operations here; the host
 * supplies it, so this package imports no platform code.
 */
export function webApp(): Hono {
  const app = new Hono();
  app.get("/", welcomeRoute);
  return app;
}
