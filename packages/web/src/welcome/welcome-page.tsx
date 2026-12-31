import type { JSX } from "hono/jsx/jsx-runtime";
import { Document } from "../design-system/document.tsx";
import { ExternalLink } from "../design-system/external-link.tsx";
import { Code, Heading, Paragraph } from "../design-system/text.tsx";
import type { Welcome } from "./welcome-presenter.ts";

/** The page anyone may see, composed only of the design system's components. */
export function WelcomePage({ welcome }: { readonly welcome: Welcome }): JSX.Element {
  return (
    <Document title={welcome.title}>
      <Heading level={1} text={welcome.title} />
      <Paragraph text={welcome.lead} />
      <Code text={welcome.command} />
      <Paragraph text={welcome.after} />
      <ExternalLink href={welcome.more.href} text={welcome.more.text} />
    </Document>
  );
}
