import { Secret } from "@politburo/core";

type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
export type SigningPair = { readonly publicKey: Key; readonly privateKey: Key };

const text = new TextEncoder();
const curve = { name: "ECDH", namedCurve: "P-256" } as const;
const es256 = { name: "ECDSA", hash: "SHA-256" };

function encode(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function signingInput(claims: { aud: string; exp: number; sub: string }): Uint8Array<ArrayBuffer> {
  const { aud, exp, sub } = claims;
  const header = encode(text.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  return text.encode(`${header}.${encode(text.encode(JSON.stringify({ aud, exp, sub })))}`);
}

// RFC 8291 sections 3 and 4. One final record, so the sequence number is zero.
export async function recordKeys(
  local: Key,
  peer: Uint8Array<ArrayBuffer>,
  receiver: Uint8Array<ArrayBuffer>,
  sender: Uint8Array<ArrayBuffer>,
  auth: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
): Promise<{ key: Key; algorithm: { name: string; iv: Uint8Array<ArrayBuffer> } }> {
  const remote = await crypto.subtle.importKey("raw", peer, curve, false, []);
  // Workers declares $public, but both runtimes accept the standard public field.
  const exchange = { name: "ECDH", public: remote };
  const shared = await crypto.subtle.deriveBits(exchange, local, 256);
  const ecdh = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const info = new Uint8Array([...text.encode("WebPush: info\0"), ...receiver, ...sender]);
  const material = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: auth, info }, ecdh, 256);
  const input = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveBits"]);
  const expand = (label: string, bits: number) =>
    crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: text.encode(`Content-Encoding: ${label}\0`) },
      input,
      bits,
    );
  const key = await crypto.subtle.importKey("raw", await expand("aes128gcm", 128), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return { key, algorithm: { name: "AES-GCM", iv: new Uint8Array(await expand("nonce", 96)) } };
}

/** RFC 8292. This key identifies the application and never participates in ECDH. */
export async function authorization(
  pair: SigningPair,
  claims: { aud: string; exp: number; sub: string },
): Promise<Secret<string>> {
  const input = signingInput(claims);
  const signature = await crypto.subtle.sign(es256, pair.privateKey, input);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  if (!(raw instanceof ArrayBuffer) || raw.byteLength !== 65 || signature.byteLength !== 64)
    throw new Error("Expected ES256");
  return new Secret(
    `vapid t=${new TextDecoder().decode(input)}.${encode(new Uint8Array(signature))}, k=${encode(new Uint8Array(raw))}`,
  );
}

/** RFC 8188 header followed by the single final record required by RFC 8291. */
export async function sealRecord(
  sender: { privateKey: Key; point: Uint8Array<ArrayBuffer> },
  receiver: Uint8Array<ArrayBuffer>,
  auth: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  notice: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (auth.length !== 16 || receiver.length !== 65 || receiver[0] !== 4) throw new Error("Invalid subscription");
  const { key, algorithm } = await recordKeys(sender.privateKey, receiver, receiver, sender.point, auth, salt);
  const encrypted = await crypto.subtle.encrypt(algorithm, key, new Uint8Array([...text.encode(notice), 2]));
  return new Uint8Array([...salt, 0, 0, 16, 0, sender.point.length, ...sender.point, ...new Uint8Array(encrypted)]);
}

/** Even a retry needs its own salt and ephemeral sender key. */
export async function encryptNotice(
  receiver: Uint8Array<ArrayBuffer>,
  auth: Uint8Array<ArrayBuffer>,
  notice: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const pair = await crypto.subtle.generateKey(curve, false, ["deriveBits"]);
  if (!("privateKey" in pair)) throw new Error("Expected ECDH pair");
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  if (!(raw instanceof ArrayBuffer)) throw new Error("Expected sender point");
  return sealRecord(
    { privateKey: pair.privateKey, point: new Uint8Array(raw) },
    receiver,
    auth,
    crypto.getRandomValues(new Uint8Array(16)),
    notice,
  );
}
