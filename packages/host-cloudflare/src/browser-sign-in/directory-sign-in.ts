import { Secret } from "@politburo/core";
import { isOwnerRequest, OwnerIdentity } from "../owner-identity/owner-identity.ts";
import type { PageReader } from "../page-sockets/page-sockets.ts";
import { PersonTokenKey } from "../person-token/person-token.ts";
import { DEPLOYMENT_SECRET_MIN_BYTES } from "../workspace-secrets/workspace-secrets.ts";
import {
  type Binding,
  type BrowserStore,
  digest,
  issueLink,
  linkKey,
  redeemLink,
  sessionId,
} from "./browser-sign-in.ts";

export type Directory = {
  readonly sql: SqlStorage;
  readonly env: Cloudflare.Env;
};

// The configured owner id can contain arbitrary text. Directory ids cannot
// contain a colon. Keep the two namespaces separate even across configuration changes.
function owner(env: Cloudflare.Env) {
  const setup = new OwnerIdentity({
    token: env.OWNER_TOKEN === undefined ? undefined : new Secret(env.OWNER_TOKEN),
    personId: env.OWNER_PERSON_ID,
  }).setUp();
  return setup.ok && setup.value.kind === "owner" ? setup.value : undefined;
}

function deploymentSecret(env: Cloudflare.Env): Secret<string> {
  if (!env.DEPLOYMENT_SECRET || new TextEncoder().encode(env.DEPLOYMENT_SECRET).length < DEPLOYMENT_SECRET_MIN_BYTES)
    throw new Error("Browser sign-in requires a deployment secret");
  return new Secret(env.DEPLOYMENT_SECRET);
}

// A separate signing secret. Neither a workspace id nor the message for
// person tokens can equal this label.
export async function store(directory: Directory, request: Request): Promise<BrowserStore> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(deploymentSecret(directory.env).reveal()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode("politburo browser session key"));
  const secret = new Secret(Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(""));
  return { sql: directory.sql, origin: new URL(request.url).origin, secret };
}

export async function admitted(directory: Directory, binding: Binding): Promise<string | undefined> {
  const { sql, env } = directory;
  const { subject, fingerprint } = binding;
  if (subject.startsWith("owner:")) {
    const held = owner(env);
    if (!held || subject !== `owner:${held.personId}`) return undefined;
    return fingerprint === (await digest(held.token)) ? held.personId : undefined;
  }
  if (subject === env.OWNER_PERSON_ID) return undefined;
  const row = sql
    .exec<{ generation: number }>("SELECT generation FROM people WHERE id = ? AND removed = 0", subject)
    .toArray()[0];
  if (!row) return undefined;
  const key = await PersonTokenKey.derive(deploymentSecret(env));
  const token = await key.sign({ person: subject, generation: row.generation });
  return fingerprint === (await digest(token)) ? subject : undefined;
}

/** Called only inside the directory transaction. A login never adds a person. */
export async function issue(directory: Directory, request: Request): Promise<Secret<string> | undefined> {
  const { env, sql } = directory;
  const held = owner(env);
  if (held && (await isOwnerRequest({ request, env }))) {
    const subject = `owner:${held.personId}`;
    const email = "owner@owner.invalid";
    sql.exec("DELETE FROM browser_user WHERE email = ? AND id <> ?", email, subject);
    sql.exec(
      "INSERT INTO browser_user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, datetime('now'), datetime('now')) ON CONFLICT(id) DO NOTHING",
      subject,
      subject,
      email,
    );
    return issueLink(await store(directory, request), { subject, email, fingerprint: await digest(held.token) });
  }
  const presented = /^person +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!presented) return undefined;
  const token = new Secret(presented);
  const person = await (await PersonTokenKey.derive(deploymentSecret(env))).verify(token);
  if (!person) return undefined;
  const binding = { subject: person.person, fingerprint: await digest(token) };
  if (!(await admitted(directory, binding))) return undefined;
  return issueLink(await store(directory, request), { ...binding, email: `${person.person}@people.invalid` });
}

/** Only a link token travels from the Continue form. Its binding comes from the stored link alone. */
export async function redeem(directory: Directory, request: Request): Promise<Secret<string> | undefined> {
  const value = request.headers.get("authorization");
  if (!value) return undefined;
  const token = new Secret(value);
  const binding = directory.sql
    .exec<Binding>("SELECT subject, fingerprint FROM browser_link WHERE identifier = ?", await linkKey(token))
    .toArray()[0];
  if (!binding || !(await admitted(directory, binding))) return undefined;
  const records = await store(directory, request);
  const cookie = request.headers.get("cookie");
  const previous = cookie && (await sessionId(records, new Secret(cookie)));
  const next = await redeemLink(records, { ...binding, token });
  // Replace both sessions in one transaction. A failed Continue keeps the old session.
  if (next && previous) directory.sql.exec("DELETE FROM browser_session WHERE id = ?", previous);
  return next;
}

/** A browser proves a person id alone. No standing or owner powers follow from the cookie. */
export async function viewer(directory: Directory, request: Request): Promise<string | undefined> {
  return (await browserSession(directory, request))?.person;
}

export async function browserSession(
  directory: Directory,
  request: Request,
): Promise<{ readonly id: string; readonly person: string } | undefined> {
  const current = await boundSession(directory, request);
  return current && { id: current.id, person: current.person };
}

/** Keep the token binding and store inside the directory transaction. */
export async function boundSession(
  directory: Directory,
  request: Request,
): Promise<(Binding & { readonly id: string; readonly person: string; readonly records: BrowserStore }) | undefined> {
  const cookie = request.headers.get("cookie");
  if (!cookie) return undefined;
  const records = await store(directory, request);
  const id = await sessionId(records, new Secret(cookie));
  if (!id) return undefined;
  const binding = directory.sql
    .exec<Binding>("SELECT subject, fingerprint FROM browser_session WHERE id = ?", id)
    .toArray()[0];
  if (!binding) return undefined;
  const person = await admitted(directory, binding);
  return person ? { id, person, records, ...binding } : undefined;
}

/** Internal lookup only. The non-bearer row id cannot sign a browser in. */
export async function pageReader(directory: Directory, id: string): Promise<PageReader | undefined> {
  const binding = directory.sql
    .exec<Binding & { expiresAt: string }>("SELECT subject,fingerprint,expiresAt FROM browser_session WHERE id = ?", id)
    .toArray()[0];
  if (!binding) return undefined;
  const expiry = Date.parse(binding.expiresAt);
  if (!(expiry > Date.now())) return undefined;
  const person = await admitted(directory, binding);
  return person && expiry > Date.now() ? { id, person, expiry } : undefined;
}
