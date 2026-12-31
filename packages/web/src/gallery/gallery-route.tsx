import type { Hono } from "hono";
import { type WebHost, webApp } from "../app/web-app.ts";
import { Gallery } from "../design-system/gallery.tsx";

/** The development entry point adds fixtures to a fresh app. No deployed route imports it. */
export function galleryApp(host: WebHost): Hono {
  const app = webApp(host);
  for (const theme of ["light", "dark"] as const) {
    app.get(`/gallery/${theme}`, (context) =>
      context.html(`<!doctype html>${<Gallery assets={host.assetPaths} theme={theme} />}`),
    );
  }
  return app;
}
