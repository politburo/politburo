// Load the directory’s lazy sign-in module outside the timed Worker requests.
import "../browser-sign-in/directory-sign-in.ts";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { serveSignIn } from "./sign-in.ts";

const origin = "https://example.invalid";
const headline = "One team of coding agents, <span>across labs and accounts</span>";

it("shows the public page without reading the directory when no session is present", async () => {
  let reads = 0;
  const unavailable = {
    ...env,
    get DIRECTORY(): never {
      reads++;
      throw new Error("Unexpected directory lookup");
    },
  };
  for (const path of ["/", "/workspaces", "/sign-in"]) {
    for (const cookie of ["", "unrelated=1", "__Secure-better-auth.session_token_other=x"]) {
      const request = new Request(`${origin}${path}`, { headers: { cookie } });
      const response = await serveSignIn(request, unavailable);
      expect(response.status).toBe(path === "/workspaces" ? 401 : 200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const html = await response.text();
      expect(html).toContain(headline);
      expect(html).not.toContain("Open a new link");
    }
  }
  expect(reads).toBe(0);
});

it("distinguishes an unusable link from an absent or stale session", async () => {
  for (const path of ["/", "/workspaces", "/sign-in", "/sign-in?token=invalid"]) {
    const response = await exports.default.fetch(
      new Request(`${origin}${path}`, { headers: { cookie: "__Secure-better-auth.session_token=invalid" } }),
    );
    const html = await response.text();
    expect(html).toContain(headline);
    expect(html.includes("Open a new link")).toBe(path.includes("?"));
    expect(html).not.toContain("still to come");
  }
});

it("redirects a signed-in visitor to their workspaces without forwarding the query", async () => {
  if (!env.DIRECTORY) throw new Error("Missing directory");
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const link = await directory.issueBrowserLink(
    new Request(origin, { headers: { authorization: `Owner ${env.OWNER_TOKEN}` } }),
  );
  const result = await directory.redeemBrowserLink(
    new Request(origin, { headers: { authorization: await link.text() } }),
  );
  const cookie = result.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Expected a session");
  const response = await exports.default.fetch(
    new Request(`${origin}/?example=1`, { redirect: "manual", headers: { cookie } }),
  );
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/workspaces");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});
