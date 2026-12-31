import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Secret } from "@politburo/core";
import { expect, it } from "vitest";
import { issueLink, linkKey, redeemLink, sessionId } from "./browser-sign-in.ts";

it("binds a hashed one-use link and its signed session to the same credential", async () => {
  if (!env.DIRECTORY) throw new Error("The test configuration binds DIRECTORY");
  const stub = env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
  const added = await stub.addPerson({ name: "Recipient", workspaces: 0 });
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    const email = `${added.id}@people.invalid`;
    const store = { sql, origin: "https://example.invalid", secret: new Secret(crypto.randomUUID()) };
    const binding = { subject: added.id, fingerprint: "original" };
    const token = await issueLink(store, { ...binding, email });
    expect(sql.exec("SELECT identifier, subject, fingerprint FROM browser_link").one()).toEqual({
      identifier: await linkKey(token),
      ...binding,
    });
    const cookie = await redeemLink(store, { ...binding, token });
    if (!cookie) throw new Error("Expected a signed cookie");
    expect(cookie.reveal()).toMatch(/HttpOnly/i);
    expect(cookie.reveal()).toMatch(/; Secure/i);
    const id = await sessionId(store, cookie);
    expect(sql.exec("SELECT id, subject, fingerprint FROM browser_session").one()).toEqual({ id, ...binding });
    expect(await redeemLink(store, { ...binding, token })).toBeUndefined();
    sql.exec("DELETE FROM browser_session");
    expect(await sessionId(store, cookie)).toBeUndefined();
  });
});

it("refuses an address with no directory user instead of signing it up", async () => {
  if (!env.DIRECTORY) throw new Error("Expected a directory");
  const stub = env.DIRECTORY.get(env.DIRECTORY.newUniqueId());
  await stub.person("missing");
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    const store = { sql, origin: "https://example.invalid", secret: new Secret(crypto.randomUUID()) };
    const binding = { subject: "missing", fingerprint: "original" };
    const token = await issueLink(store, { ...binding, email: "missing@people.invalid" });
    expect(await redeemLink(store, { ...binding, token })).toBeUndefined();
    expect(sql.exec("SELECT count(*) AS n FROM browser_user").one().n).toBe(0);
  });
});
