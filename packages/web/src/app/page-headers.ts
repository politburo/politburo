/**
 * The content security policy of every page, as Browser boundaries in
 * docs/design/web-view.md sets it: nothing by default, no objects, base
 * URI or framing, and only the deployment's own scripts, styles, fonts and
 * images, its own forms, and its own connections. `'self'` admits the
 * deployment's secure socket too, since a browser matches `wss:` against an
 * `https:` origin. No inline script or style is allowed, so the page has no
 * inline handlers.
 */
export const CONTENT_SECURITY_POLICY: string = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

/**
 * The headers on every answer of the web view. No shared cache keeps a
 * page, since a page may be private; the referrer names no path or query;
 * and a browser takes no answer for another type or inside another's frame.
 */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "strict-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};
