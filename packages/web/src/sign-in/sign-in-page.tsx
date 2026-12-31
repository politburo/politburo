import type { JSX } from "hono/jsx/jsx-runtime";
import type { AssetPaths } from "../app/web-app.ts";
import { ContinueForm } from "../design-system/continue-form.tsx";
import { Document } from "../design-system/document.tsx";
import { RetryLink } from "../design-system/retry-link.tsx";
import { SignInCard } from "../design-system/sign-in-card.tsx";
import { Heading, Paragraph } from "../design-system/text.tsx";
import { presentSignIn, type SignIn } from "./sign-in-presenter.ts";

export function SignInPage({ state, assets }: { readonly state: SignIn; readonly assets: AssetPaths }): JSX.Element {
  const { title, detail } = presentSignIn(state);
  return (
    <Document assets={assets} title={title}>
      <SignInCard>
        <Heading level={1} text={title} />
        <Paragraph text={detail} />
        {state.kind === "continue" && <ContinueForm token={state.token} />}
        {state.kind === "signed-in" && (
          <>
            <Paragraph text="This list is incomplete. Only workspaces that confirmed your access appear here." />
            {state.workspaces.map((name) => (
              <Paragraph key={name} text={name} />
            ))}
            {state.retry && <RetryLink />}
          </>
        )}
      </SignInCard>
    </Document>
  );
}
