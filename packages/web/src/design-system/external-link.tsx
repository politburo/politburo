import { visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";

/** A link to somewhere outside the web view, such as a reference in mail. */
export type ExternalLinkProps = {
  readonly href: string;
  readonly text: string;
};

/**
 * The one way a page links outside itself. Hono escapes an attribute but does
 * not check what a URL names, so only an explicit HTTP or HTTPS address with
 * no credentials in it becomes a link, opened with no opener and no
 * referrer, and its host is shown beside the text so the text cannot pass for
 * another site. Any other address is never followed, but it is shown beside
 * the text as text, since a reference in mail is often the point of it; one
 * holding a password is not shown, so the page never prints a secret.
 */
export function ExternalLink({ href, text }: ExternalLinkProps): JSX.Element {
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
  const shown = url !== null && url.password !== "" ? "an address holding a password, not shown" : visibleLine(href);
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
