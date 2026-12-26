/**
 * The SHA-256 of a text's UTF-8, as 64 lowercase hex digits: two for each of
 * the digest's 32 bytes, most significant first.
 *
 * A stored refusal's digest of a value nothing checked, a stored command id
 * and a plan's hash are each this over a text of their own making, so a
 * change here moves every one of them; each is pinned by a test against a
 * value written out by hand.
 */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
