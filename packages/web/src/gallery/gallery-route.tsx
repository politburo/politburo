import { Secret } from "@politburo/core";
import type { Hono } from "hono";
import { type WebHost, webApp } from "../app/web-app.ts";
import { Gallery } from "../design-system/gallery.tsx";
import { inboxPage } from "../inbox/inbox-route.tsx";
import { passkeysPage } from "../passkeys/passkeys-route.tsx";
import type { SignIn } from "../sign-in/sign-in-presenter.ts";
import { signInPage } from "../sign-in/sign-in-route.tsx";
import { landingPage } from "../welcome/welcome-route.tsx";
import { inboxSamples, sampleInbox } from "./inbox-samples.ts";
import { replySamples, sampleReply } from "./reply-samples.ts";

// The recorder only needs fixed page states. No session, cookie or redeemable link.
const samples: Record<string, SignIn> = {
  continue: { kind: "continue", token: new Secret(""), csrf: new Secret("") },
  partial: { kind: "signed-in", person: "viewer", workspaces: ["shop"], unconfirmed: ["studio"], retry: true },
  confirmed: { kind: "signed-in", person: "viewer", workspaces: ["shop", "studio"], unconfirmed: [], retry: false },
};

/** The development entry point adds fixtures to a fresh app. No deployed route imports it. */
export function galleryApp(host: WebHost): Hono {
  const app = webApp(host);
  for (const state of replySamples)
    app.get(`/gallery/reply/${state}`, () => inboxPage(sampleReply(state), host.assetPaths));
  for (const state of ["empty", "saved"]) {
    app.get(`/gallery/passkeys/${state}`, () =>
      passkeysPage(
        {
          person: "viewer",
          csrf: new Secret(""),
          keys: state === "empty" ? [] : [{ id: "", name: "Work laptop" }],
        },
        host.assetPaths,
      ),
    );
  }
  app.get("/gallery/sample/landing", () => landingPage("landing", host.assetPaths));
  app.get("/gallery/sample/signed-out", () => landingPage("signed-out", host.assetPaths));
  app.get("/gallery/sample/expired", () => landingPage("again", host.assetPaths));
  app.get("/gallery/sample/recovery", () => landingPage("again", host.assetPaths));
  for (const theme of ["light", "dark"] as const) {
    app.get(`/gallery/${theme}`, (context) =>
      context.html(`<!doctype html>${<Gallery assets={host.assetPaths} theme={theme} />}`),
    );
  }
  for (const [name, state] of Object.entries(samples)) {
    app.get(`/gallery/sample/${name}`, () => signInPage(state, host.assetPaths));
  }
  for (const state of inboxSamples) {
    app.get(`/gallery/inbox/${state}`, () => inboxPage(sampleInbox(state), host.assetPaths));
  }
  return app;
}
