import type { Context } from "hono";
import { WelcomePage } from "./welcome-page.tsx";
import { presentWelcome } from "./welcome-presenter.ts";

/** GET of the page anyone may see. It reads nothing, so it runs no operation. */
export function welcomeRoute(context: Context): Response | Promise<Response> {
  return context.html(`<!doctype html>${<WelcomePage welcome={presentWelcome()} />}`);
}
