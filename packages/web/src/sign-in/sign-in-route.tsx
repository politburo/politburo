import { PAGE_HEADERS } from "../app/page-headers.ts";
import type { AssetPaths } from "../app/web-app.ts";
import { landingPage } from "../welcome/welcome-route.tsx";
import { SignInPage } from "./sign-in-page.tsx";
import type { SignIn } from "./sign-in-presenter.ts";

/** Render only what the host has already checked. Never pass a request URL to the renderer. */
export function signInPage(state: SignIn | { readonly kind: "again" }, assets: AssetPaths): Response {
  if (state.kind === "again") return landingPage("again", assets);
  return new Response(`<!doctype html>${<SignInPage state={state} assets={assets} />}`, {
    headers: { ...PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}
