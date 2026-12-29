// The checks of the settings a person gives the host's scripts that run
// against a deployment, the smoke run and the release suite, so the two
// refuse the same values in the same words.

/** Whether a URL names this machine: localhost, `[::1]` or an address in 127.0.0.0/8. */
export function onThisMachine(url: URL): boolean {
  return ["localhost", "[::1]"].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
}

/**
 * An https URL, or an http one for a Worker on this machine, with nothing past
 * its origin but a trailing slash. Plain http elsewhere would send the owner
 * token in the clear.
 */
export function isOrigin(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && onThisMachine(url))) &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "" &&
    url.username === "" &&
    url.password === ""
  );
}

/** Why the base URL or the owner token cannot be used, or nothing when both can. */
export function refusedConnection(baseUrl: string, ownerToken: string): string | undefined {
  if (!isOrigin(baseUrl)) {
    return "POLITBURO_BASE_URL is not the Worker's https origin (or http on this machine), with no path, query or credentials.";
  }
  // Headers refuses such a value with an error that quotes it, and the run prints its errors.
  if (!/^[\x21-\x7e]+$/.test(ownerToken)) {
    return "POLITBURO_OWNER_TOKEN holds a character a header cannot carry: only visible ASCII, with no spaces or line breaks.";
  }
  return undefined;
}
