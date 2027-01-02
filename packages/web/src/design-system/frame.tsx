import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { TeamMark } from "./team-mark.tsx";
import { formatUnread } from "./unread.js";

type FrameProps = {
  readonly person: string;
  readonly inbox: string;
  readonly active?: boolean;
  readonly home?: boolean;
  readonly detail?: boolean;
  readonly unread?: number | undefined;
  readonly partial?: boolean;
  readonly missing?: readonly string[];
  readonly updated: string;
  readonly help?: Child;
  readonly tools?: Child;
  readonly find?: string;
  readonly refresh?: string;
  readonly children: Child;
};

export function Sidebar(m: FrameProps): JSX.Element {
  const count = formatUnread(m.unread, !!m.partial, m.missing);
  return (
    <aside id="sidebar" tabindex={-1} aria-label="Navigation">
      <div class="frame-brand">
        <TeamMark />
        Politburo
        <a href={m.home ? m.inbox : m.detail ? "#detail-menu" : "#menu"} aria-label="Close menu">
          ×
        </a>
      </div>
      <a class="frame-inbox" href={m.inbox} aria-current={m.active ? "page" : undefined}>
        <svg
          class="frame-tray"
          aria-hidden="true"
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linejoin="round"
        >
          <path d="M3 13 6 5h12l3 8v6H3zM3 13h5l2 3h4l2-3h5" />
        </svg>
        Inbox
        {m.active && (
          <>
            <span
              class="frame-count"
              aria-hidden="true"
              hidden={!count.badge}
              title={m.partial ? "Unread subtotal" : "Unread"}
            >
              {count.badge}
            </span>
            <span class="spoken-count" data-badge-label="">
              {count.badgeLabel}
            </span>
          </>
        )}
      </a>
      {m.tools ?? (
        <div class="frame-tools" hidden>
          <svg
            class="frame-search"
            width="18"
            height="18"
            aria-hidden="true"
            viewBox="0 0 18 18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
          >
            <circle cx="7.5" cy="7.5" r="5.25" />
            <path d="M11.5 11.5 16 16" />
          </svg>
          <input
            type="search"
            aria-label={m.find ? `Find in ${m.find}` : "Find a workspace"}
            placeholder={m.find ? `Find in ${m.find}` : "Find a workspace"}
            autocomplete="off"
          />
          <span role="status" hidden>
            No matches
          </span>
        </div>
      )}
      <div class="frame-navigation">{m.children}</div>
      <footer>
        <div class="frame-reader">
          <span aria-hidden="true">{Array.from(m.person)[0]}</span>
          <div>
            {m.person}
            <small data-freshness="" data-updated={m.updated}>
              Updated {m.updated.slice(11, 16)} UTC
            </small>
          </div>
        </div>
        {m.refresh && (
          <a href={m.refresh} data-tree-refresh="" aria-label="Refresh" title="Refresh">
            <svg
              width="18"
              height="18"
              viewBox="0 0 18 18"
              fill="none"
              role="img"
              aria-label="Refresh"
              stroke="currentColor"
              stroke-width="1.6"
            >
              <path d="M15 7a6.3 6.3 0 1 0 0 4M15 2v5h-5" />
            </svg>
          </a>
        )}
        <details class="mail-help">
          <summary aria-label="Help">
            <span aria-hidden="true">?</span>
          </summary>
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

export function Menu({ detail }: { readonly detail?: boolean }): JSX.Element {
  return (
    <a class="frame-menu" id={detail ? "detail-menu" : "menu"} href="#sidebar" aria-label="Menu">
      <svg role="img" aria-label="Menu" width="22" height="22" viewBox="0 0 22 22">
        <path d="M2 5h18M2 11h18M2 17h18" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      </svg>
    </a>
  );
}
