import { type Secret, visibleLine } from "@politburo/core";
import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { Thread, type ThreadProps } from "./conversation.tsx";
import { Menu, Sidebar } from "./frame.tsx";
import { type MailProps, Message, Preview } from "./mail.tsx";

import { Reply, type ReplyView } from "./reply.tsx";

type Row = {
  readonly mail: MailProps;
  readonly action: string;
  readonly name: string;
  readonly choice?: { readonly command: string; readonly csrf: Secret<string> };
};
export type InboxProps = {
  readonly person: string;
  readonly updated: string;
  readonly badge: string;
  readonly badgeLabel: string;
  readonly unread?: number;
  readonly owner: boolean;
  readonly continuity?: string;
  readonly warning: boolean;
  readonly teams: readonly { name: string; href: string }[];
  readonly workspaces: readonly string[];
  readonly topology: string;
  readonly workspace: string;
  readonly segment: "open" | "done" | "combined";
  readonly openList: string;
  readonly doneList: string;
  readonly clear: string;
  readonly retry: string;
  readonly back: string;
  readonly older?: string;
  readonly empty?: string;
  readonly unconfirmed: readonly string[];
  readonly rows: readonly Row[];
  readonly thread?: ThreadProps;
  readonly recovery?: ReplyView;
  readonly selected?: MailProps | string;
};
function Open({ item }: { readonly item: Row }): JSX.Element {
  const { mail, action, name, choice } = item;
  const description = `time-${mail.id} first-${mail.id} second-${mail.id}`;
  if (!choice)
    return (
      <a class="mail-action" id={mail.id} href={action} aria-label={name} aria-describedby={description}>
        <Preview mail={mail} />
      </a>
    );
  return (
    <form method="post" action={action}>
      <input type="hidden" name="command" value={choice.command} />
      <input type="hidden" name="csrf" value={choice.csrf.reveal()} />
      <button id={mail.id} class="mail-action" aria-label={name} aria-describedby={description} type="submit">
        <Preview mail={mail} />
      </button>
    </form>
  );
}
export function InboxList({ model: m, tools }: { readonly model: InboxProps; readonly tools?: Child }): JSX.Element {
  const selected = m.selected;
  const filter = [m.workspace, m.topology].filter(Boolean).join(" / ");
  return (
    <div
      data-controller="inbox"
      data-reader={m.continuity}
      data-action="submit->inbox#remember click->inbox#remember pagehide@window->inbox#leave pageshow@window->inbox#restore"
      class="inbox"
      data-selected={selected !== undefined ? "yes" : "no"}
      data-turbo="false"
    >
      <div hidden class="live-state">
        <span id="status" aria-live="polite"></span>
        <button hidden type="button" data-live-retry="">
          Retry
        </button>
        <button hidden type="button" data-newer="">
          New messages
        </button>
      </div>
      <div class="mail-panes frame">
        <Sidebar
          active
          detail={selected !== undefined}
          tools={tools}
          inbox="/workspaces"
          person={m.person}
          unread={m.unread}
          partial={m.warning}
          missing={m.unconfirmed.map((name) => visibleLine(name))}
          updated={m.updated}
          help={
            <>
              <p>Opening a New message records receipt. Marking it done is a separate action.</p>
              <p>The unread count covers only workspaces that answered.</p>
              {m.owner && <p>Older workspaces may be missing until someone opens them by name.</p>}
            </>
          }
        >
          {m.teams.length > 0 && (
            <nav class="mail-teams" aria-label="Workspace teams">
              {m.teams.map((team) => (
                <a key={team.name} href={team.href} data-initial={Array.from(team.name)[0]}>
                  {team.name}
                </a>
              ))}
            </nav>
          )}
        </Sidebar>
        <div class="mail-columns">
          <section class="mail-queue" aria-labelledby="inbox">
            <header class="mail-header">
              <Menu />
              <h1 id="inbox" tabindex={-1}>
                Inbox
              </h1>

              {m.segment !== "done" && (
                <span class="mail-phone-count" role="status" hidden={!m.badge}>
                  <span aria-hidden="true" data-phone-badge="">
                    {m.badge}
                  </span>
                  <span class="spoken-count">{m.badgeLabel}</span>
                </span>
              )}
              <details class="mail-options" data-filtered={filter ? "yes" : undefined}>
                <summary aria-label="Filters" title="Filters">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    width="20"
                    height="20"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linecap="round"
                  >
                    <path d="M3 7h5m4 0h9M3 17h9m4 0h5" />
                    <circle cx="10" cy="7" r="2" />
                    <circle cx="14" cy="17" r="2" />
                  </svg>
                </summary>
                <form action="/workspaces" method="get" class="mail-filters">
                  <input type="hidden" name="segment" value={m.segment === "done" ? "done" : "open"} />
                  <label>
                    Workspace
                    <select name="workspace">
                      <option value="">All workspaces</option>
                      {m.workspace && !m.workspaces.includes(m.workspace) && (
                        <option selected value={m.workspace}>
                          Unconfirmed · {visibleLine(m.workspace)}
                        </option>
                      )}
                      {m.workspaces.map((name) => (
                        <option key={name} value={name} selected={name === m.workspace}>
                          {visibleLine(name)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Topology
                    <input
                      name="topology"
                      value={m.topology}
                      maxlength={64}
                      placeholder="All topologies"
                      pattern={"[A-Za-z0-9][A-Za-z0-9_\\-]*"}
                    />
                  </label>
                  <button type="submit">Filter</button>
                  {filter && (
                    <a data-filter-clear="" hidden={!m.warning} href={m.clear}>
                      Clear filters
                    </a>
                  )}
                </form>
              </details>
              <nav class="mail-segments" aria-label="Inbox views">
                <a href={m.openList} aria-current={m.segment === "open" ? "page" : undefined}>
                  To deal with
                </a>
                <a href={m.doneList} aria-current={m.segment === "done" ? "page" : undefined}>
                  Done
                </a>
              </nav>
              {m.segment === "combined" && <p>Older mail from both views</p>}
            </header>
            <div class="mail-list">
              <div class={m.warning ? "coverage warning" : "coverage"} hidden={!m.warning && !filter}>
                {filter && <span data-filter="">{visibleLine(filter)}</span>}
                <span role="status" data-count="" hidden={!m.warning}>
                  {m.warning &&
                    (m.unconfirmed.length
                      ? `Couldn’t reach ${m.unconfirmed.map((name) => visibleLine(name)).join(", ")}`
                      : "Some workspaces haven’t answered")}
                </span>
                <a data-retry="" hidden={!m.warning} href={m.retry}>
                  Retry
                </a>
                {filter && (
                  <a data-clear="" hidden={m.warning} href={m.clear}>
                    Clear
                  </a>
                )}
              </div>
              {m.empty && (
                <p role="status" class="mail-empty">
                  {m.empty}
                </p>
              )}
              {m.rows.map((item) => (
                <article
                  key={item.mail.id}
                  class="mail-row"
                  data-new={item.mail.status === "New" ? "yes" : "no"}
                  aria-current={typeof selected === "object" && selected.id === item.mail.id ? "true" : undefined}
                >
                  <Open item={item} />
                </article>
              ))}
              {m.older && (
                <a class="mail-action" href={m.older}>
                  Older
                </a>
              )}
            </div>
          </section>
          {selected !== undefined ? (
            <section
              class="mail-detail"
              data-thread={m.thread?.action}
              aria-labelledby={m.thread ? "thread-title" : "message"}
            >
              <div class="message-inner">
                {m.thread && typeof selected === "object" ? (
                  <Thread model={m.thread} back={`${m.back}#${selected.id}`} />
                ) : (
                  <>
                    <header class="message-heading">
                      <Menu detail />
                      <a
                        class="mail-back"
                        href={m.back + (typeof selected === "string" ? "#inbox" : `#${selected.id}`)}
                        aria-label="Back to inbox"
                      >
                        Back
                      </a>
                      <h1 tabindex={-1} autofocus id="message">
                        Message
                      </h1>
                    </header>
                    {typeof selected === "string" ? <p role="alert">{selected}</p> : <Message mail={selected} />}
                    {m.recovery && <Reply model={m.recovery} />}
                  </>
                )}
              </div>
            </section>
          ) : (
            <div class="no-selection">Choose a message to read it here.</div>
          )}
        </div>
      </div>
    </div>
  );
}

export function ReloadInbox({ href }: { readonly href: string }): JSX.Element {
  return (
    <section class="sign-in">
      <small>Politburo</small>
      <h1>Reload your inbox</h1>
      <p>This view is out of date. Check your latest messages before trying again.</p>
      <a href={href} data-turbo="false">
        Reload inbox
      </a>
    </section>
  );
}
