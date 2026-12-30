import { visibleBody, visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";

// Text from anyone is shown, never read: Hono escapes it as HTML, and the
// core's visible rules show the controls, separators and hidden characters a
// sender could use to reorder or hide what a reader sees. A body keeps its
// tabs and newlines; every other piece of text is one line.

/** A page's or a section's heading. */
export function Heading({ text, level }: { readonly text: string; readonly level: 1 | 2 }): JSX.Element {
  return level === 1 ? <h1>{visibleLine(text)}</h1> : <h2>{visibleLine(text)}</h2>;
}

/** A paragraph of one line of text. */
export function Paragraph({ text }: { readonly text: string }): JSX.Element {
  return <p>{visibleLine(text)}</p>;
}

/**
 * A message's body, its tabs and newlines kept. The text keeps them, and the
 * stylesheet that shows them as they were written, by its rule for `.body`,
 * comes with the host's assets (#642); until then a browser folds them into
 * spaces, and no page shows a body.
 */
export function Body({ text }: { readonly text: string }): JSX.Element {
  return <p class="body">{visibleBody(text)}</p>;
}

/** A command or a name to type, as code. */
export function Code({ text }: { readonly text: string }): JSX.Element {
  return <code>{visibleLine(text)}</code>;
}
