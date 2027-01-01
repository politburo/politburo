/** Use the request origin only for a deployment serving everything at one address. */
export function webOrigin(env: Cloudflare.Env, url: URL): string {
  const value = env.WEB_ORIGIN;
  if (value === undefined) return url.origin;
  // Check the spelling before URL normalises away path segments or empty credentials.
  if (typeof value === "string" && /^https?:\/\/[^/@?#\\\s]+\/?$/i.test(value) && URL.canParse(value)) {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      return parsed.origin;
  }
  throw new Error("WEB_ORIGIN must be an HTTPS origin or a local test origin");
}
