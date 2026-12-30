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
 * another site. Anything else is shown as text, never followed.
 */
export function ExternalLink({ href, text }: ExternalLinkProps): JSX.Element {
  const url = followable(href);
  if (url === undefined) return <span>{visibleLine(text)}</span>;
  return (
    <span>
      <a href={url.href} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">
        {visibleLine(text)}
      </a>{" "}
      <small>({visibleLine(url.host)})</small>
    </span>
  );
}

function followable(href: string): URL | undefined {
  const url = URL.parse(href);
  if (url === null) return undefined;
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  return url;
}
