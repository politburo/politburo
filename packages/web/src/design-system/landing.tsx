import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { ExternalLink } from "./external-link.tsx";
import { TeamMark } from "./team-mark.tsx";

const repo = "https://github.com/politburo/politburo";

export function Landing({
  headline,
  accent,
  intro,
  command,
  again,
  children,
}: {
  readonly headline: string;
  readonly accent: string;
  readonly intro: string;
  readonly command: string;
  readonly again: boolean;
  readonly children: Child;
}): JSX.Element {
  const card = (
    <section class="landing-card" aria-labelledby="entry">
      {again ? <h1 id="entry">Open a new link</h1> : <h2 id="entry">Sign in</h2>}
      {again && <p class="link-warning">This link can’t be used. Run the command again.</p>}
      <div hidden class="entry-key" data-controller="entry">
        <button type="button" data-action="entry#signIn">
          Sign in with a passkey
        </button>
        <p role="status" aria-live="polite" data-entry-target="status"></p>
      </div>
      <p>Run this in your terminal to get a sign-in link.</p>
      <div class="landing-command">
        <span aria-hidden="true">$</span>
        <code>{command}</code>
      </div>
      <p>The link works once, for five minutes.</p>
      <p class="access-note">For access, ask the server owner.</p>
    </section>
  );
  return (
    <div class="landing">
      <header>
        <TeamMark />
        Politburo
      </header>
      <div class="landing-grid">
        <div class="landing-copy">
          {again && card}
          <div class="landing-intro">
            {again ? (
              <h2>
                {headline} <span>{accent}</span>
              </h2>
            ) : (
              <h1>
                {headline} <span>{accent}</span>
              </h1>
            )}
            <p>{intro}</p>
          </div>
          {!again && card}
        </div>
        {children}
      </div>
      <footer>
        <strong>Politburo is open source.</strong>
        <ExternalLink href={`${repo}#why-use-it`} text="Why use Politburo?" />
        <ExternalLink href={`${repo}/blob/main/docs/your-own.md`} text="Run your own" />
        <ExternalLink href={repo} text="Repository" />
      </footer>
    </div>
  );
}
