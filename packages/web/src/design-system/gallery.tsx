import { Secret } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { AssetPaths } from "../app/web-app.ts";
import { ContinueForm } from "./continue-form.tsx";
import { Document } from "./document.tsx";
import { ExternalLink } from "./external-link.tsx";
import { InboxList, type InboxProps } from "./inbox.tsx";
import { RetryLink } from "./retry-link.tsx";
import { SignInCard } from "./sign-in-card.tsx";
import { Body, Code, Heading, Paragraph } from "./text.tsx";

/** Fixed examples only. The theme links load whole documents even without script. */
export function Gallery({
  assets,
  theme,
}: {
  readonly assets: AssetPaths;
  readonly theme: "light" | "dark";
}): JSX.Element {
  return (
    <Document assets={assets} theme={theme} title={`Component gallery · ${theme}`}>
      <div class="gallery">
        <header>
          <small>Politburo</small>
          <Heading level={1} text="Component gallery" />
          <nav aria-label="Theme" data-turbo="false">
            <a href="/gallery/light" aria-current={theme === "light" ? "page" : undefined}>
              Light
            </a>
            <a href="/gallery/dark" aria-current={theme === "dark" ? "page" : undefined}>
              Dark
            </a>
          </nav>
        </header>
        <SignInCard>
          <Heading level={2} text="Sign in to Politburo" />
          <ContinueForm csrf={new Secret("gallery-proof")} token={new Secret("gallery-example")} />
          <RetryLink />
        </SignInCard>
        <section>
          <Heading level={2} text="Paragraph and code" />
          <Paragraph text="The review is complete." />
          <Code text="pnpm check" />
        </section>
        <section>
          <Heading level={2} text="Message body" />
          <small>Line break and tab</small>
          <Body text={"First line\nSecond\tcolumn"} />
          <small>Markup and a hidden character</small>
          <Body text={"<script>alert(1)</script>\u202e"} />
          <small>Unbroken text</small>
          <Body text={"0123456789".repeat(6)} />
        </section>
        <section>
          <Heading level={2} text="External links" />
          <ExternalLink text="HTTPS" href="https://example.invalid/notes" />
          <ExternalLink text="HTTP" href="http://example.invalid/notes" />
          <ExternalLink text="Plain text" href="notes.txt" />
          <ExternalLink text="Withheld" href="https://hidden@example.invalid/" />
        </section>
        <section>
          <Heading level={2} text="Your message" />
          <div class="own-message">
            <Body text="Here are the changes." />
            <ExternalLink text="Read the notes" href="https://example.invalid/notes" />
          </div>
        </section>
      </div>
    </Document>
  );
}

/** Preview the space for local tree search only in the development gallery. */
export function FrameGallery({
  assets,
  model,
}: {
  readonly assets: AssetPaths;
  readonly model: InboxProps;
}): JSX.Element {
  return (
    <Document disableSnapshots assets={assets} title="Inbox · Frame preview">
      <InboxList
        model={model}
        tools={
          <div class="frame-tools">
            <input type="search" placeholder="Find" aria-label="Find (preview)" disabled />
          </div>
        }
      />
    </Document>
  );
}
