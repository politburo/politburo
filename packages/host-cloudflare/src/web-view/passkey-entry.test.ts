import "../browser-sign-in/passkey-sign-in.ts";
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

const origin = "https://example.invalid";
function send(action: string, init?: RequestInit) {
  return exports.default.fetch(new Request(`${origin}/sign-in/passkey/${action}`, { ...init, redirect: "manual" }));
}

it("offers a passkey above CLI recovery without starting a ceremony", async () => {
  for (const path of ["/", "/sign-in", "/sign-in?token=invalid", "/workspaces"]) {
    const response = await exports.default.fetch(new Request(origin + path));
    const html = await response.text();
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(html).toContain("Sign in with a passkey");
    expect(html.indexOf("Sign in with a passkey")).toBeLessThan(html.indexOf("politburo web"));
  }
});

it("requires the web origin and the browser’s form proof for each passkey POST", async () => {
  const form = await send("form");
  expect(form.status).toBe(200);
  expect(form.headers.get("cache-control")).toContain("no-store");
  const cookie = form.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Missing form cookie");
  const { proof } = await form.json<{ proof: string }>();
  const headers = { cookie, "x-passkey-proof": proof, origin, "content-type": "application/json" };
  for (const path of ["options", "complete"]) {
    expect((await send(path)).status).toBe(405);
    for (const change of [
      { cookie: "" },
      { origin: "null" },
      { origin: "" },
      { origin: "https://other.invalid" },
      { "x-passkey-proof": "" },
    ]) {
      const refused = await send(path, { method: "POST", headers: { ...headers, ...change } });
      expect(refused.status).toBe(403);
      expect(refused.headers.has("set-cookie")).toBe(false);
    }
  }
  const options = await send("options", { method: "POST", headers });
  expect(options.status).toBe(200);
  expect(options.headers.get("cache-control")).toContain("no-store");
  const result = await options.json<{ rpId: string; userVerification: string }>();
  expect(result.rpId).toBe("example.invalid");
  expect(result.userVerification).toBe("required");
  const bad = await send("complete", { method: "POST", headers, body: "{}" });
  expect(bad.ok).toBe(false);
  expect(bad.headers.has("set-cookie")).toBe(false);
  expect(bad.headers.has("clear-site-data")).toBe(false);
});
