import "../browser-sign-in/passkeys.ts";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { origin, signIn } from "../browser-sign-in/passkey-test-support.ts";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";

function visit(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(origin + path, { ...init, redirect: "manual" }));
}

async function signedIn() {
  if (!env.DIRECTORY) throw new Error("Expected a directory");
  const stub = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const person = await stub.addPerson({ name: "Viewer", workspaces: 0 });
  const cookie = await signIn(stub, person.id);
  const page = await visit("/passkeys", { headers: { cookie } });
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toContain("no-store");
  const html = await page.text();
  const proof = /name="csrf" value="([0-9a-f]{64})"/.exec(html)?.[1];
  if (!proof) throw new Error("Missing registration proof");
  return { cookie, html, proof, other: await signIn(stub, person.id) };
}

it("requires a session and keeps passkey operations off GET", async () => {
  expect((await visit("/passkeys")).status).toBe(401);
  const expired = await visit("/passkeys/remove", {
    method: "POST",
    headers: { origin },
    body: new URLSearchParams({ id: "stale", csrf: "stale" }),
  });
  expect(expired.status).toBe(403);
  const html = await expired.text();
  expect(html).toContain("politburo web");
  expect(html).not.toContain("Open a new link");
  for (const path of ["options", "register", "remove"]) {
    expect((await visit(`/passkeys/${path}`)).status).toBe(405);
  }
});

it("offers registration only to the same session and origin as the page", async () => {
  const { html, cookie, proof, other } = await signedIn();
  expect(html).toContain("No passkeys yet");
  expect(html).toContain("Renewing");
  expect(html.includes(cookie)).toBe(false);
  const headers = { cookie, origin, "content-type": "application/json", "x-passkey-proof": proof };
  for (const change of [
    { origin: "" },
    { origin: "null" },
    { origin: "https://other.invalid" },
    { cookie: other },
    { "x-passkey-proof": "" },
  ]) {
    for (const path of ["options", "register"]) {
      const response = await visit(`/passkeys/${path}`, {
        method: "POST",
        headers: { ...headers, ...change },
        body: "{}",
      });
      expect(response.status).toBe(403);
      expect(response.headers.has("set-cookie")).toBe(false);
    }
  }
  const options = await visit("/passkeys/options", { method: "POST", headers });
  expect(options.status).toBe(200);
  expect(options.headers.get("cache-control")).toContain("no-store");
  expect(options.headers.has("set-cookie")).toBe(true);
  expect((await options.json<{ rp: { id: string } }>()).rp.id).toBe("example.invalid");
});

it("checks the removal form before acting, including when accounts change", async () => {
  const { cookie, other, proof } = await signedIn();
  const body = new URLSearchParams({ id: "absent", csrf: proof });
  for (const headers of [{ cookie, origin: "null" }, { cookie: other, origin }, { cookie }]) {
    expect((await visit("/passkeys/remove", { method: "POST", headers, body })).status).toBe(403);
  }
  body.append("id", "another");
  expect((await visit("/passkeys/remove", { method: "POST", headers: { cookie, origin }, body })).status).toBe(400);
});

it("accepts a 512-byte removal form for a missing record and refuses 513 bytes", async () => {
  const { cookie, proof } = await signedIn();
  const submit = (size: number) => {
    const body = new URLSearchParams({ csrf: proof, id: "" });
    body.set("id", "x".repeat(size - body.toString().length));
    expect(new TextEncoder().encode(body.toString()).length).toBe(size);
    return visit("/passkeys/remove", { method: "POST", headers: { cookie, origin }, body });
  };
  const missing = await submit(512);
  expect(missing.status).toBe(303);
  expect(missing.headers.get("location")).toBe("/passkeys#not-removed");
  const oversized = await submit(513);
  expect(oversized.status).toBe(400);
  expect(oversized.headers.has("location")).toBe(false);
});
