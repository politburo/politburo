import { expect, it } from "vitest";

const text = new TextEncoder();
const curve = { name: "ECDH", namedCurve: "P-256" } as const;
const signing = { name: "ECDSA", namedCurve: "P-256" } as const;
const es256 = { name: "ECDSA", hash: "SHA-256" };

async function ephemeral(algorithm: typeof signing | typeof curve) {
  const usage = algorithm.name === "ECDSA" ? (["sign", "verify"] as const) : (["deriveBits"] as const);
  const pair = await crypto.subtle.generateKey(algorithm, false, [...usage]);
  if (!("privateKey" in pair)) throw new Error("Expected a key pair");
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  if (!(raw instanceof ArrayBuffer)) throw new Error("Expected an uncompressed public point");
  return { privateKey: pair.privateKey, point: new Uint8Array(raw) };
}

function bytes(encoded: string) {
  const data = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(data, (c) => c.charCodeAt(0));
}
function encode(data: Uint8Array) {
  return btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function signingInput(claims: { aud: string; exp: number; sub: string }) {
  const header = encode(text.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  return text.encode(`${header}.${encode(text.encode(JSON.stringify(claims)))}`);
}

// RFC 8291 sections 3 and 4. One final record, so the sequence number is zero.
async function recordKeys(
  local: Awaited<ReturnType<typeof crypto.subtle.importKey>>,
  peer: Uint8Array<ArrayBuffer>,
  receiver: Uint8Array<ArrayBuffer>,
  sender: Uint8Array<ArrayBuffer>,
  auth: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
) {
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

export function checkWebPush(): void {
  it("verifies the published VAPID signature over the exact claims in RFC 8292 section 2.4", async () => {
    const input = signingInput({ aud: "https://push.example.net", exp: 1453523768, sub: "mailto:push@example.com" });
    const publicKey = await crypto.subtle.importKey(
      "raw",
      bytes("BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs"),
      signing,
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        es256,
        publicKey,
        bytes("i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA"),
        input,
      ),
    ).toBe(true);
  });

  it("signs a synthetic push request with a raw ES256 signature and an uncompressed public key", async () => {
    const endpoint = new URL("https://push.example.invalid/deliver/device");
    const input = signingInput({ aud: endpoint.origin, exp: 1700003600, sub: "https://site.example.invalid/contact" });
    const pair = await ephemeral(signing);
    const signature = new Uint8Array(await crypto.subtle.sign(es256, pair.privateKey, input));
    const raw = pair.point;
    expect(signature.length).toBe(64);
    expect(raw.length).toBe(65);
    expect(raw[0]).toBe(4);
    // Keep the request in memory. Verify the values read back from its header.
    const signed = new TextDecoder().decode(input);
    const request = new Request(endpoint.href, {
      method: "POST",
      headers: { Authorization: `vapid t=${signed}.${encode(signature)}, k=${encode(raw)}` },
    });
    const header = request.headers.get("Authorization") ?? "";
    const match = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
    if (!match?.[1] || !match[2] || !match[3]) throw new Error("Expected VAPID credentials");
    const verifier = await crypto.subtle.importKey("raw", bytes(match[3]), signing, false, ["verify"]);
    expect(await crypto.subtle.verify(es256, verifier, bytes(match[2]), text.encode(match[1]))).toBe(true);
  });

  it("reproduces the 144-byte aes128gcm body from RFC 8291 section 5 using Appendix A", async () => {
    // Published example inputs only. The signing key is separate from this exchange.
    const sender = bytes("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    const receiver = bytes("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
    const salt = bytes("DGv6ra1nlYgDCS1FRnbzlw");
    const local = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: encode(sender.slice(1, 33)),
        y: encode(sender.slice(33)),
        d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      },
      curve,
      false,
      ["deriveBits"],
    );
    const { key, algorithm } = await recordKeys(
      local,
      receiver,
      receiver,
      sender,
      bytes("BTBZMqHH6r4Tts7J_aSIgg"),
      salt,
    );
    const message = text.encode("When I grow up, I want to be a watermelon");
    const encrypted = await crypto.subtle.encrypt(algorithm, key, new Uint8Array([...message, 2]));
    // RFC 8188 header: salt, record size 4096, key id length, sender's public point.
    const body = new Uint8Array([...salt, 0, 0, 16, 0, sender.length, ...sender, ...new Uint8Array(encrypted)]);
    // The published body decodes to 144 bytes despite the example HTTP length of 145.
    expect(body.length).toBe(144);
    expect(encode(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("opens a synthetic notice on the receiving side with independent ephemeral keys", async () => {
    const server = await ephemeral(curve);
    const device = await ephemeral(curve);
    const sender = server.point;
    const receiver = device.point;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const send = await recordKeys(server.privateKey, receiver, receiver, sender, auth, salt);
    const read = await recordKeys(device.privateKey, sender, receiver, sender, auth, salt);
    const record = text.encode("New message in shop\u0002");
    const encrypted = await crypto.subtle.encrypt(send.algorithm, send.key, record);
    const opened = await crypto.subtle.decrypt(read.algorithm, read.key, encrypted);
    expect(new Uint8Array(opened)).toEqual(record);
  });
}
