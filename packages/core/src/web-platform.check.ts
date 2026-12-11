// Proves that the core's compiler settings give it the web-standard types it
// is allowed to use (fetch, Request, Response and WebCrypto) without the DOM
// library or the Workers types. Type-checked only; nothing imports it.

export async function signedDigest(url: string, secret: Uint8Array<ArrayBuffer>): Promise<number> {
  const request = new Request(url, { method: "POST", body: "{}" });
  const response: Response = await fetch(request);
  const body = new TextEncoder().encode(await response.text());
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, body);
  const digest = await crypto.subtle.digest("SHA-256", body);
  return signature.byteLength + digest.byteLength;
}
