import { visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";

/** A link to somewhere outside the web view, such as a reference in mail. */
export type ExternalLinkProps = {
  readonly compactUrn?: boolean;
  readonly href: string;
  readonly text: string;
};

/**
 * The one way a page links outside itself. Hono escapes an attribute but does
 * not check what a URL names, so only an explicit HTTP or HTTPS address with
 * no credentials in it becomes a link, opened with no opener and no
 * referrer, and its host is shown beside the text so the text cannot pass for
 * another site. Any other address is never followed, but it is shown beside
 * the text as text, since a reference in mail is often the point of it, but
 * for one that `mayHoldCredential` withholds: a credential the parser finds,
 * or text before an at sign after `//`. A secret written any other way, such
 * as after a single slash in an address that does not parse, is shown as
 * written.
 */
export function ExternalLink({ href, text, compactUrn }: ExternalLinkProps): JSX.Element {
  const url = URL.parse(href);
  if (url !== null && followable(url)) {
    return (
      <span>
        <a href={url.href} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">
          {visibleLine(text)}
        </a>{" "}
        <small>({visibleLine(url.host)})</small>
      </span>
    );
  }
  const withheld = mayHoldCredential(href, url);
  if (compactUrn && !withheld && url?.protocol === "urn:" && /^urn:[^/]/i.test(href))
    return (
      <span>
        <span class="thread-spoken">{visibleLine(text)}: </span>
        {visibleLine(href)}
      </span>
    );
  const shown = withheld ? "an address that may hold a credential, not shown" : visibleLine(href);
  return (
    <span>
      {visibleLine(text)} <small>({shown})</small>
    </span>
  );
}

function followable(url: URL): boolean {
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  return url.username === "" && url.password === "";
}

/**
 * The parser reads the authority of a web address as a browser does, so for
 * one that parses with a web scheme its word is taken, and an at sign later
 * in the path, as in `https://example.org/@person`, shows the address. Any
 * other address is asked of its raw text as well: one that does not parse,
 * such as one with a bad port or a password holding `#`, `?` or `/`, or one
 * that parses as something else, such as `//person:secret@host` or
 * `jdbc:postgresql://user:secret@host`, still carries its credentials before
 * an at sign after `//`. A token is often given as the user name alone, so a
 * user name hides an address too. An at sign hidden from the pattern by an
 * invisible character between the slashes is left, as the sender's text is
 * shown as written, its hidden characters escaped.
 */
export function mayHoldCredential(href: string, url: URL | null = URL.parse(href)): boolean {
  if (url !== null && (url.username !== "" || url.password !== "")) return true;
  if (url !== null && WEB_SCHEMES.has(url.protocol)) return false;
  return AT_SIGN_AFTER_SLASHES.test(href);
}

/**
 * The schemes whose authority the URL standard parses, so its reading stands.
 * An HTTP or HTTPS address with no user name is a link and never asks.
 */
const WEB_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);

const AT_SIGN_AFTER_SLASHES = /\/\/\S*@/;
