import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { ExternalLink } from "./external-link.tsx";

const repo = "https://github.com/politburo/politburo";

export function Landing({
  headline,
  intro,
  command,
  again,
  children,
}: {
  readonly headline: string;
  readonly intro: string;
  readonly command: string;
  readonly again: boolean;
  readonly children: Child;
}): JSX.Element {
  return (
    <div class={again ? "landing landing-again" : "landing"}>
      <header>
        <span class="team-mark" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        Politburo
      </header>
      <div class="landing-grid">
        <div class="landing-copy">
          <div class="landing-intro">
            <h1>{headline}</h1>
            <p>{intro}</p>
          </div>
          <section class="landing-card" aria-labelledby="entry">
            <h2 id="entry">{again ? "Open a new link" : "Sign in"}</h2>
            {again && <p class="link-warning">This link can’t be used. Run the command again.</p>}
            <p>In the terminal where you use Politburo, run</p>
            <div class="landing-command">
              <span aria-hidden="true">$</span>
              <code>{command}</code>
            </div>
            <p>The link works once, for five minutes.</p>
            <p class="access-note">For access, ask the server owner.</p>
          </section>
        </div>
        {children}
      </div>
      <footer>
        <ExternalLink href={`${repo}#why-use-it`} text="Why use Politburo?" />
        <ExternalLink href={`${repo}/blob/main/docs/your-own.md`} text="Run your own" />
        <ExternalLink href={repo} text="Repository" />
      </footer>
    </div>
  );
}
