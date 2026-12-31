import type { Context } from "hono";
import type { AssetPaths } from "../app/web-app.ts";
import { WelcomePage } from "./welcome-page.tsx";
import { presentWelcome } from "./welcome-presenter.ts";

/** GET of the page anyone may see. It reads nothing, so it runs no operation. */
export function welcomeRoute(context: Context, assets: AssetPaths): Response | Promise<Response> {
  return context.html(`<!doctype html>${<WelcomePage welcome={presentWelcome()} assets={assets} />}`);
}
