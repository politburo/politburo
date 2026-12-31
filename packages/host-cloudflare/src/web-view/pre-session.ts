import { Secret } from "@politburo/core";

// Simultaneous first visits cannot see each other's Set-Cookie. Give
// each new key an independent name, then reuse the first one we see.
const PREFIX = "__Host-politburo-pre-";
const FLAGS = "Path=/; Secure; HttpOnly; SameSite=Lax";
const encoder = new TextEncoder();

function keys(request: Request) {
  const entries = new Map<string, Secret<string> | undefined>();
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const field = pair.trim();
    if (!field.startsWith(PREFIX)) continue;
    const id = field.slice(PREFIX.length, PREFIX.length + 32);
    if (!/^[a-f0-9]{32}$/.test(id) || field[PREFIX.length + 32] !== "=") continue;
    const value = field.slice(PREFIX.length + 33);
    entries.set(id, !entries.has(id) && /^[a-f0-9]{64}$/.test(value) ? new Secret(value) : undefined);
  }
  return entries;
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
): Promise<{ readonly cookies: readonly Secret<string>[]; readonly csrf: Secret<string> }> {
  const entries = keys(request);
  const existing = Array.from(entries).find(([, key]) => key !== undefined);
  const id = existing?.[0] ?? hex(crypto.getRandomValues(new Uint8Array(16)));
  const key = existing?.[1] ?? new Secret(hex(crypto.getRandomValues(new Uint8Array(32))));
  const cookies = [new Secret(`${PREFIX}${id}=${key.reveal()}; Max-Age=300; ${FLAGS}`)];
  // Only a burst of simultaneous first visits creates extra keys. Keep
  // four tabs' keys after such a burst and let unrefreshed keys expire.
  for (const extra of Array.from(entries.keys())
    .filter((name) => name !== id)
    .slice(3, 11)) {
    cookies.push(new Secret(`${PREFIX}${extra}=; Max-Age=0; ${FLAGS}`));
  }
  return { cookies, csrf: new Secret(id + (await proof(key, token)).reveal()) };
}

/** A pre-session grants no authority. Verify it before asking the directory to consume a link. */
export async function matchesForm(
  request: Request,
  form: { readonly token: Secret<string>; readonly csrf: string | null },
): Promise<boolean> {
  if (!form.csrf || !/^[a-f0-9]{96}$/.test(form.csrf)) return false;
  const key = keys(request).get(form.csrf.slice(0, 32));
  if (!key) return false;
  const expected = await proof(key, form.token);
  return crypto.subtle.timingSafeEqual(encoder.encode(expected.reveal()), encoder.encode(form.csrf.slice(32)));
}
