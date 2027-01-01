import { PAGE_HEADERS } from "../app/page-headers.ts";
import type { AssetPaths } from "../app/web-app.ts";
import { WelcomePage } from "./welcome-page.tsx";
import { presentWelcome } from "./welcome-presenter.ts";

export function landingPage(state: "landing" | "signed-out" | "again", assets: AssetPaths): Response {
  return new Response(`<!doctype html>${<WelcomePage welcome={presentWelcome(state === "again")} assets={assets} />}`, {
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
    status: state === "landing" ? 200 : 401,
  });
}
