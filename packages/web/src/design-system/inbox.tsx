import { type Secret, visibleLine } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { type MailProps, Message } from "./mail.tsx";

type Row = {
  readonly mail: MailProps;
  readonly action: string;
  readonly name: string;
  readonly choice?: { readonly command: string; readonly csrf: Secret<string> };
};
export type InboxProps = {
  readonly person: string;
  readonly unread: number;
  readonly workspaces: readonly string[];
  readonly topology: string;
  readonly workspace: string;
  readonly retry: string;
  readonly back: string;
  readonly older?: string;
  readonly empty?: string;
  readonly unconfirmed: readonly string[];
  readonly rows: readonly Row[];
  readonly selected?: MailProps | string;
};
function Open({ item }: { readonly item: Row }): JSX.Element {
  const { mail, action, name, choice } = item;
  if (!choice)
    return (
      <a class="mail-action" id={mail.id} href={action} aria-label={name}>
        Open
      </a>
    );
  return (
    <form method="post" action={action}>
      <input type="hidden" name="command" value={choice.command} />
      <input type="hidden" name="csrf" value={choice.csrf.reveal()} />
      <button id={mail.id} class="mail-action" aria-label={name} type="submit">
        {mail.status === "New" ? "Open and receive" : "Open"}
      </button>
    </form>
  );
}
export function Inbox({ model: m }: { readonly model: InboxProps }): JSX.Element {
  const selected = m.selected;
  return (
    <div
      data-controller="inbox"
      data-action="submit->inbox#remember click->inbox#remember pagehide@window->inbox#leave pageshow@window->inbox#restore"
      class="inbox"
      data-selected={selected !== undefined ? "yes" : "no"}
      data-turbo="false"
    >
      <section class="mail-list" aria-labelledby="inbox">
        <header>
          <small>Signed in as {m.person}</small>
          <h1 id="inbox" tabindex={-1}>
            Inbox
          </h1>
        </header>
        <div class="coverage">
          <a data-retry="" href={m.retry}>
            Retry
          </a>
          <strong>Inbox coverage incomplete</strong>
          {m.workspaces.length > 0 && (
            <div role="status">
              <b>{m.unread}</b> unread in workspaces that answered
            </div>
          )}
          {m.unconfirmed.length > 0 && <p>Unconfirmed · {m.unconfirmed.map((name) => visibleLine(name)).join(", ")}</p>}
        </div>
        <form action="/workspaces" method="get" class="mail-filters">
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
          <a href="/workspaces">Clear filters</a>
        </form>
        <p class="mail-hint">Opening a New message records receipt. Marking it done is a separate action.</p>
        {m.empty && (
          <p role="status" class="mail-empty">
            {m.empty}
          </p>
        )}
        {m.rows.map((item) => (
          <article
            key={item.mail.id}
            class="mail-row"
            aria-current={typeof selected === "object" && selected.id === item.mail.id ? "true" : undefined}
          >
            <Message mail={item.mail} />
            <Open item={item} />
          </article>
        ))}
        {m.older && (
          <a class="mail-action" href={m.older}>
            Older
          </a>
        )}
      </section>
      {selected !== undefined && (
        <section class="mail-detail" aria-labelledby="message">
          <a href={m.back + (typeof selected === "string" ? "#inbox" : `#${selected.id}`)}>Back to inbox</a>
          <h1 tabindex={-1} autofocus id="message">
            Message
          </h1>
          {typeof selected === "string" ? (
            <p role="alert">{selected}</p>
          ) : (
            <>
              <article class={selected.reason ? "own-message" : "incoming"}>
                <Message mail={selected} />
              </article>
              {selected.closed && (
                <p>
                  Closed workspace. People can still read and choose mail. Sessions can collect it when the workspace
                  reopens. Replies wait until then.{selected.reason && " This returned delivery won’t resume."}
                </p>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
