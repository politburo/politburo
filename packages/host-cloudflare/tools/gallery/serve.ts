import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { galleryApp } from "@politburo/web/gallery";
import { BUNDLED_ASSETS } from "../../src/web-view/bundled-assets.ts";

// Only this local process imports the gallery. It has no deployment
// bindings, and serves the same page policy, Turbo and component styles.
const { stylesheet, turbo } = BUNDLED_ASSETS;
const css = `${stylesheet.body}\n${readFileSync("tools/gallery/gallery.css", "utf8")}`;
const app = galleryApp({
  assetPaths: {
    passkeys: BUNDLED_ASSETS.passkeys.path,
    inbox: BUNDLED_ASSETS.inbox.path,
    tree: BUNDLED_ASSETS.tree.path,
    stylesheet: "/gallery.css",
    turbo: turbo.path,
  },
  notFound: () => new Response("Not found", { status: 404 }),
});
app.get("/gallery.css", () => new Response(css, { headers: { "Content-Type": stylesheet.type } }));
app.get(turbo.path, () => new Response(turbo.body, { headers: { "Content-Type": turbo.type } }));

for (const asset of [BUNDLED_ASSETS.tree, BUNDLED_ASSETS.passkeys, BUNDLED_ASSETS.inbox, BUNDLED_ASSETS.stimulus]) {
  app.get(asset.path, () => new Response(asset.body, { headers: { "Content-Type": asset.type } }));
}

const server = createServer(async (request, reply) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    reply.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const response = await app.request(request.url ?? "/", { method: request.method });
  reply.writeHead(response.status, Object.fromEntries(response.headers));
  reply.end(await response.text());
});

server.listen(4173, "127.0.0.1", () => {
  process.stdout.write("Gallery: http://127.0.0.1:4173/gallery/light\n");
});
