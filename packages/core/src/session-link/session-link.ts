import type { Brand } from "../brand/brand.ts";
import { err, ok, type Result } from "../result/result.ts";
import { holdsStandingInvite } from "../standing-invite-text/standing-invite-text.ts";

// The web address of a position's session, where its harness gives one: the
// page a person opens to reach the session, so an owner who sees its mail
// wait can go to it (issue #309). A session sends it with its calls, in a
// header, and the control plane keeps the one of the session bound now
// beside when it was last heard from. It is a fact about how to reach a
// position's session, so it is topology's, not work's, and it is not an
// event: it changes no model.

/** A session's web address, as {@link sessionLink} checked it: an `https://` URL of visible ASCII in its plain form, within the bound. */
export type SessionLink = Brand<string, "SessionLink">;

/**
 * The longest link kept: 2048 characters. A harness's address for a session
 * is far shorter; the bound keeps a session from storing a large text in a
 * row it rewrites, and from filling an owner's line.
 */
export const SESSION_LINK_MAX_LENGTH = 2048;

export type SessionLinkError = {
  readonly code: "session_link_too_long" | "session_link_not_visible_ascii" | "session_link_not_https";
};

// Visible ASCII alone: no space, no control character and nothing past
// U+007E, so the text a session gives is the text an owner is shown, and no
// character can look like another.
const VISIBLE_ASCII = /^[!-~]+$/;

// The plain form of an https URL's start: the scheme in lower case and two
// slashes, then a host. The URL parser also takes `https:host`, a third
// slash and backslashes for slashes, which a reader that follows RFC 3986,
// as a terminal's link finder may, takes differently: `https://a\@b/` is a
// to a browser and b to such a reader. The text is kept as given, so the
// check takes only a form every reader reads alike.
const PLAIN_START = /^https:\/\/[^/\\]/;

/**
 * Checks a session's link: at most {@link SESSION_LINK_MAX_LENGTH}
 * characters of visible ASCII, beginning `https://` and a host, with no
 * backslash, which parse as an `https:` URL holding no user name or
 * password, since an owner is shown it and may open it. The text is kept as
 * it was given, not as the URL parser would write it.
 */
export function sessionLink(text: string): Result<SessionLink, SessionLinkError> {
  if (text.length > SESSION_LINK_MAX_LENGTH) return err({ code: "session_link_too_long" });
  if (!VISIBLE_ASCII.test(text)) return err({ code: "session_link_not_visible_ascii" });
  if (!PLAIN_START.test(text) || text.includes("\\")) return err({ code: "session_link_not_https" });
  const url = URL.parse(text);
  if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    return err({ code: "session_link_not_https" });
  }
  return ok(text as SessionLink);
}

/**
 * The request header that carries the calling session's web address, where
 * its harness gives one (see {@link SessionLink}). A header, not a key of a
 * request's body: every route reads its body with a strict schema, so a key
 * a server does not know would refuse the call on a server older than the
 * client, while a header it does not know changes nothing. The route refuses a standing
 * invite here (#488). It ignores other invalid links so a mistake by the
 * harness costs the session no call (24 Dec 2026, #309).
 */
export const SESSION_LINK_HEADER = "politburo-session-link";

/** The link a request carries in {@link SESSION_LINK_HEADER}, or absent when it carries none that checks. */
export function sessionLinkOf(request: Request): SessionLink | undefined {
  const text = request.headers.get(SESSION_LINK_HEADER);
  // Caller resolution records contact before the route refuses the request.
  if (text === null || holdsStandingInvite(text)) return undefined;
  const link = sessionLink(text);
  return link.ok ? link.value : undefined;
}
