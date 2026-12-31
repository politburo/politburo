import { visibleLine } from "@politburo/core";
import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";

/** A whole page: what every URL serves, whatever a frame updates later. */
export function Document({ title, children }: { readonly title: string; readonly children: Child }): JSX.Element {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <title>{visibleLine(title)}</title>
      </head>
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
