import { Secret } from "@politburo/core";

// The browser holds one short-lived random key. Bind each form to its
// particular link without keeping any server-side state for a preview.
const NAME = "__Host-politburo-pre";
const encoder = new TextEncoder();

function keys(request: Request): string[] {
  const prefix = `${NAME}=`;
  return (request.headers.get("cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(prefix))
    .map((pair) => pair.slice(prefix.length));
}

function valid(key: string | undefined | null): key is string {
  return typeof key === "string" && /^[a-f0-9]{64}$/.test(key);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function proof(key: Secret<string>, token: Secret<string>): Promise<Secret<string>> {
  const signing = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key.reveal()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", signing, encoder.encode(token.reveal()));
  return new Secret(hex(new Uint8Array(mac)));
}

/** Refresh the lifetime for a second tab without invalidating the first tab's form. */
export async function preSession(
  request: Request,
  token: Secret<string>,
): Promise<{ readonly cookie: Secret<string>; readonly csrf: Secret<string> }> {
  const [held, ...others] = keys(request);
  const key = new Secret(valid(held) && others.length === 0 ? held : hex(crypto.getRandomValues(new Uint8Array(32))));
  return {
    cookie: new Secret(`${NAME}=${key.reveal()}; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=Lax`),
    csrf: await proof(key, token),
  };
}

/** A pre-session grants no authority. Verify it before asking the directory to consume a link. */
export async function matchesForm(
  request: Request,
  form: { readonly token: Secret<string>; readonly csrf: string | null },
): Promise<boolean> {
  const [held, ...others] = keys(request);
  if (!valid(held) || others.length !== 0 || !valid(form.csrf)) return false;
  const expected = await proof(new Secret(held), form.token);
  return crypto.subtle.timingSafeEqual(encoder.encode(expected.reveal()), encoder.encode(form.csrf));
}
