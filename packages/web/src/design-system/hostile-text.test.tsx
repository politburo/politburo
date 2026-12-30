import { visibleLine } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { Document } from "./document.tsx";
import { ExternalLink } from "./external-link.tsx";
import { Body, Code, Heading, Paragraph } from "./text.tsx";

// A sender writes what it likes: markup, an attribute's end, a bidi override
// that reorders a line, a hidden tag character and a terminal's escape. Each
// must reach the reader as text, the hidden ones shown as escapes.
const HOSTILE = `<script>alert(1)</script><img src=x onerror="alert(2)">\u202egnp.exe\u{e0041}\u001b[2J'&`;
const SHOWN =
  "&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&quot;alert(2)&quot;&gt;\\u202egnp.exe\\u{e0041}\\x1b[2J&#39;&amp;";

function rendered(element: unknown): string {
  return String(element);
}

describe("text from mail", () => {
  it("renders as text in each text component, never as markup", () => {
    expect(rendered(<Paragraph text={HOSTILE} />)).toBe(`<p>${SHOWN}</p>`);
    expect(rendered(<Heading level={2} text={HOSTILE} />)).toBe(`<h2>${SHOWN}</h2>`);
    expect(rendered(<Code text={HOSTILE} />)).toBe(`<code>${SHOWN}</code>`);
  });

  it("keeps a body's tabs and newlines and nothing else that is hidden", () => {
    expect(rendered(<Body text={`one\ttwo\nthree\u2028${HOSTILE}`} />)).toBe(
      `<p class="body">one\ttwo\nthree\\u2028${SHOWN}</p>`,
    );
  });

  it("is never a link but by an HTTP or HTTPS address with no credentials, and shows any other address as text", () => {
    for (const href of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox",
      "mailto:person@example.org",
      "//evil.example/path",
      "/a/path/here",
      "https://person@evil.example/",
      "not a url",
      `mailto:${HOSTILE}`,
    ]) {
      const link = rendered(<ExternalLink href={href} text={HOSTILE} />);
      expect(link, href).not.toContain("<a");
      expect(link, href).toBe(`<span>${SHOWN} ${rendered(<small>({visibleLine(href)})</small>)}</span>`);
    }
  });

  it("never shows an address that holds a password, with a user name or without one", () => {
    for (const href of [
      "https://person:secret@evil.example/",
      "https://:secret@evil.example/",
      "ftp://:secret@evil.example/",
    ]) {
      const link = rendered(<ExternalLink href={href} text="Read more" />);
      expect(link, href).toBe("<span>Read more <small>(an address holding a password, not shown)</small></span>");
    }
  });

  it("links an HTTPS or HTTP address, with no opener or referrer, and shows its host beside the text", () => {
    expect(rendered(<ExternalLink href={'https://example.org/a?b="c"'} text="Read more" />)).toBe(
      '<span><a href="https://example.org/a?b=%22c%22" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Read more</a> <small>(example.org)</small></span>',
    );
    expect(rendered(<ExternalLink href="http://example.org/" text={HOSTILE} />)).toContain(
      `>${SHOWN}</a> <small>(example.org)</small>`,
    );
  });

  it("shows a host as its letters, so one spelled to look like another cannot pass for it", () => {
    expect(rendered(<ExternalLink href="https://exаmple.org/" text="x" />)).toContain(
      "<small>(xn--exmple-4nf.org)</small>",
    );
  });

  it("titles a whole page with the title as text, its hidden characters shown", () => {
    expect(rendered(<Document title={HOSTILE}>{""}</Document>)).toContain(`<title>${SHOWN}</title>`);
  });
});
