import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { TeamMark } from "./team-mark.tsx";

type FrameProps = {
  readonly person: string;
  readonly inbox: string;
  readonly active?: boolean;
  readonly unread?: number | undefined;
  readonly partial?: boolean;
  readonly freshness: string;
  readonly help?: Child;
  readonly tools?: Child;
  readonly children: Child;
};

export function Sidebar(m: FrameProps): JSX.Element {
  return (
    <aside id="sidebar" tabindex={-1} aria-label="Navigation">
      <div class="frame-brand">
        <TeamMark />
        Politburo
        <a href="#menu" aria-label="Close menu">
          ×
        </a>
      </div>
      <a class="frame-inbox" href={m.inbox} aria-current={m.active ? "page" : undefined}>
        Inbox
        {m.active && (
          <span class="frame-count" hidden={m.unread === undefined} title={m.partial ? "Unread subtotal" : "Unread"}>
            {m.unread}
            {m.partial && m.unread !== undefined ? " subtotal" : ""}
          </span>
        )}
      </a>
      {m.tools}
      <div class="frame-navigation">{m.children}</div>
      <footer>
        <div class="frame-reader">
          <span aria-hidden="true">{Array.from(m.person)[0]}</span>
          <div>
            {m.person}
            <small data-freshness="">{m.freshness}</small>
          </div>
        </div>
        <details class="mail-help">
          <summary>Help</summary>
          <p>Signed in as {m.person}</p>
          <p>
            <a href="/passkeys">Manage passkeys</a>
          </p>
          {m.help}
        </details>
      </footer>
    </aside>
  );
}

export function Menu(): JSX.Element {
  return (
    <a id="menu" href="#sidebar" aria-label="Menu">
      <span aria-hidden="true">☰</span> Menu
    </a>
  );
}
