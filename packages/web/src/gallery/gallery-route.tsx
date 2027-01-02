import { Secret } from "@politburo/core";
import type { Hono } from "hono";
import { type WebHost, webApp } from "../app/web-app.ts";
import { FrameGallery, Gallery } from "../design-system/gallery.tsx";
import { presentInbox } from "../inbox/inbox-presenter.ts";
import { inboxPage, recoveryPage, reloadInboxPage } from "../inbox/inbox-route.tsx";
import { inboxPath } from "../inbox/query.ts";
import { passkeysPage } from "../passkeys/passkeys-route.tsx";
import type { SignIn } from "../sign-in/sign-in-presenter.ts";
import { signInPage } from "../sign-in/sign-in-route.tsx";
import { landingPage } from "../welcome/welcome-route.tsx";
import { readTreeQuery } from "../workspace-tree/query.ts";
import { treePage } from "../workspace-tree/workspace-tree-route.tsx";
import { inboxSamples, sampleInbox } from "./inbox-samples.ts";
import { replySamples, sampleReply } from "./reply-samples.ts";
import { sampleHistory, sampleSendTree, sampleTree } from "./tree-samples.ts";
import { sampleSend } from "./tree-send-samples.ts";

// The recorder only needs fixed page states. No session, cookie or redeemable link.
const samples: Record<string, SignIn> = {
  continue: { kind: "continue", token: new Secret(""), csrf: new Secret("") },
  partial: { kind: "signed-in", person: "viewer", workspaces: ["shop"], unconfirmed: ["studio"], retry: true },
  confirmed: { kind: "signed-in", person: "viewer", workspaces: ["shop", "studio"], unconfirmed: [], retry: false },
};

/** The development entry point adds fixtures to a fresh app. No deployed route imports it. */
export function galleryApp(host: WebHost): Hono {
  const app = webApp(host);
  const clock = new Date("2027-01-02T12:00:00Z");
  app.get("/gallery/frame", (context) =>
    context.html(
      `<!doctype html>${<FrameGallery assets={{ ...host.assetPaths, turbo: host.assetPaths.inbox ?? host.assetPaths.turbo }} model={presentInbox(sampleInbox("selected"), clock)} />}`,
    ),
  );
  app.get("/gallery/teams", (context) => {
    const params = new URL(context.req.url).searchParams;
    params.set("workspace", "shop");
    params.delete("closed");
    const example = context.req.query("compose");
    params.delete("compose");
    if (example === "numbered") params.set("address", "position");
    const query = readTreeQuery(params);
    if (!query) return context.notFound();
    const conversation = sampleHistory(query, example);
    return treePage(
      {
        tree: {
          ...sampleSendTree(example),
          ...(context.req.query("closed") ? { closedAt: sampleTree.at } : {}),
          ...(conversation ? { conversation } : {}),
        },
        person: "viewer",
        workspace: "shop",
        send: sampleSend(query, example),
        ...query,
      },
      { ...host.assetPaths, turbo: host.assetPaths.tree ?? host.assetPaths.turbo },
    );
  });
  const older = sampleInbox("older");
  app.get("/gallery/reply/reload", () => reloadInboxPage(inboxPath(older.scope), host.assetPaths));
  for (const kind of ["scoped", "combined"])
    app.get(`/gallery/reply/${kind}-unavailable`, () => {
      const recovery = sampleReply("unavailable").recovery;
      if (!recovery) throw new Error("Missing pending example");
      const { workspace: _, ...combined } = older.scope;
      const scope =
        kind === "scoped"
          ? older.scope
          : {
              ...combined,
              before: new Map(sampleInbox("filled").page.entries.map((entry) => [entry.workspace, entry.cursor])),
            };
      return recoveryPage({ person: older.person, scope, recovery }, host.assetPaths);
    });
  for (const state of ["write", "reference", "pending", "retry", "sent"] as const)
    app.get(`/gallery/reply/scoped-${state}`, () =>
      inboxPage(
        { ...sampleReply(state), scope: older.scope, page: older.page, choices: older.choices },
        host.assetPaths,
      ),
    );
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
    app.get(`/gallery/inbox/${state}`, () => inboxPage(sampleInbox(state), host.assetPaths, clock));
  }
  return app;
}
