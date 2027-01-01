import { visibleLine } from "@politburo/core";
import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { AssetPaths } from "../app/web-app.ts";

/**
 * A whole page: what every URL serves, whatever a frame updates later. It
 * names the stylesheet and Turbo where the host serves them, as a module,
 * which a browser runs after the page is parsed.
 */
export function Document({
  title,
  theme,
  disableSnapshots,
  passkeyEntry,
  assets,
  children,
}: {
  readonly title: string;
  readonly theme?: "light" | "dark";
  readonly disableSnapshots?: boolean;
  readonly passkeyEntry?: boolean;
  readonly assets: AssetPaths;
  readonly children: Child;
}): JSX.Element {
  return (
    <html lang="en" data-theme={theme}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        {disableSnapshots && <meta name="turbo-cache-control" content="no-cache" />}
        <title>{visibleLine(title)}</title>
        <link rel="stylesheet" href={assets.stylesheet} />
        <script type="module" src={assets.turbo} />
        {passkeyEntry && assets.passkeys && <script type="module" src={assets.passkeys} />}
      </head>
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
