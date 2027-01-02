import { standingInvitePattern } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { Menu, Sidebar } from "./frame.tsx";

import { type MailProps, Message } from "./mail.tsx";

import { Reply, type ReplyView } from "./reply.tsx";

export type TreeSend = {
  recovery?: { prefix: string; check: ReplyView["csrf"] };
  form: ReplyView | undefined;
  direct: boolean;
  latest: string;
  alternate: string | undefined;
  unconfirmed: boolean;
};
type Thread = {
  send?: TreeSend & { numbered: boolean; closed: boolean };
  title: string;
  branch: string;
  toggle: { included: boolean; href: string } | undefined;
  older: string | undefined;
  latest: string | undefined;
  empty: string | undefined;
  messages: MailProps[];
};
export type Row = {
  thread: string;
  id: string;
  href: string;
  name: string;
  path: string;
  parent: string;
  role: string;
  colour: number;
  state: string;
  grants: string[];
  reason: string | undefined;
  warning: string | undefined;
  listening: string;
  presence: string;
  generation: number | undefined;
  unread: number;
  unfinished: number | undefined;
  asked: string;
  heard: string;
  drain: string | undefined;
  retired: boolean;
  selected: boolean;
  reading: boolean;
};
export type Branch = {
  thread?: string;
  id: string;
  name: string;
  alerts: string[];
  children: Branch[];
  rows: Row[];
  retired: boolean;
  groups: { name: string; role: string; occupied: number; ceiling: number; rows: Row[] }[];
};
export type TreeModel = {
  thread: Thread | undefined;
  all: string;
  person: string;
  workspace: string;
  at: string;
  closed: string | undefined;
  inbox: string;
  back: string;
  refresh: string;
  missing: string | undefined;
  selected: Row | undefined;
  branches: Branch[];
};
function Position({ row: r }: { row: Row }): JSX.Element {
  const contact = `${r.listening} · ${r.presence}`;
  const name = r.retired ? r.path : r.name;
  return (
    <li class="tree-row" data-find={r.path}>
      <a
        class="position-link"
        href={r.href}
        id={`position-${r.id}`}
        aria-current={r.selected && !r.reading ? "page" : undefined}
        aria-label={`Details · ${r.path} · ${contact}`}
        title={`Details · ${contact}`}
      >
        <span class="mail-avatar" data-role-colour={r.colour || undefined}>
          {Array.from(r.name)[0]?.toUpperCase()}
          <span
            role="img"
            class="tree-dot"
            aria-label={contact}
            data-present={r.presence === "Present" ? "" : undefined}
            data-listening={r.listening === "Listening" ? "" : undefined}
          />
        </span>
      </a>
      <a
        class="tree-scope position-name"
        id={`history-${r.id}`}
        aria-current={r.reading ? "page" : undefined}
        href={r.thread}
      >
        <span>
          {name}
          {r.grants.length > 0 && (
            <span role="img" aria-label="May direct">
              {" "}
              ↑
            </span>
          )}
        </span>
        {r.warning ? (
          <span class="tree-warning" title={r.reason}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" />
              <path d="M8 4v4l3 2" />
            </svg>
            <span class="tree-only">{r.reason} </span>
            {r.warning}
          </span>
        ) : (
          r.unread > 0 && <span class="position-meta">{r.unread} unread</span>
        )}
      </a>
    </li>
  );
}
function Section({ branch: b, active }: { branch: Branch; active: string | undefined }): JSX.Element {
  return (
    <li class="tree-branch" data-find={b.name}>
      {b.thread && (
        <a
          class="tree-scope"
          id={`scope-${b.id}`}
          aria-label={`With me · ${b.id}`}
          aria-current={active === b.id ? "page" : undefined}
          href={b.thread}
        >
          {b.name}
        </a>
      )}
      <details data-action="toggle->tree#toggle" open={!b.retired || b.rows.some((r) => r.selected)} data-branch={b.id}>
        <summary
          aria-label={b.thread ? `Toggle ${b.id}` : b.name}
          aria-describedby={b.alerts.length ? `alerts-${b.id}` : undefined}
        >
          <span class="tree-chevron" aria-hidden="true">
            ›
          </span>
          <span class={b.thread ? "tree-copy" : undefined}>{b.name}</span>
          {b.alerts.length > 0 && (
            <span id={`alerts-${b.id}`} class="branch-alerts tree-warning">
              {b.alerts.map((alert, i) => (
                <span key={i}>{alert}</span>
              ))}
            </span>
          )}
        </summary>
        <ul class="branch-contents">
          {b.rows.map((row) => (
            <Position key={row.id} row={row} />
          ))}
          {b.groups.map((g) => (
            <li class="position-group" key={g.name} data-find={g.name}>
              <div>
                <span>
                  <span class="tree-only">Group · </span>
                  {g.name}
                </span>
                <span class="position-meta">
                  {g.occupied} of {g.ceiling}
                  <span class="tree-only"> occupied · {g.role}</span>
                </span>
              </div>
              <ul aria-label={`Group · ${g.name}`}>
                {g.rows.map((row) => (
                  <Position key={row.id} row={row} />
                ))}
              </ul>
            </li>
          ))}
          {b.children.map((branch) => (
            <Section key={branch.id} branch={branch} active={active} />
          ))}
        </ul>
      </details>
    </li>
  );
}
function Detail({ row: r }: { row: Row }): JSX.Element {
  return (
    <article>
      <header class="tree-title">
        <div>
          <p class="position-meta">{r.parent}</p>
          <h2>{r.name}</h2>
        </div>
        <a class="tree-thread" href={r.thread}>
          With me
        </a>
      </header>
      <p>
        {r.role} · {r.state}
      </p>
      {r.grants.map((grant) => (
        <p key={grant}>{grant}</p>
      ))}
      {r.reason && (
        <p class="tree-warning">
          {r.reason}.{" "}
          {r.warning === "Lapsed"
            ? "The listener has not asked again since the lapse, even if the mail was read."
            : r.warning !== "Waiting" && `Oldest unread mail at this update · ${r.warning}`}
        </p>
      )}
      <dl>
        <dt>Listener</dt>
        <dd>{r.listening}</dd>
        <dt>Presence</dt>
        <dd>{r.presence}</dd>
        <dt>Position ID</dt>
        <dd>{r.id}</dd>
        {r.generation !== undefined && (
          <>
            <dt>Generation</dt>
            <dd>{r.generation}</dd>
          </>
        )}
        <dt>Last asked</dt>
        <dd>{r.asked}</dd>
        <dt>Last heard</dt>
        <dd>{r.heard}</dd>
        <dt>Unread</dt>
        <dd>{r.unread}</dd>
        {r.unfinished !== undefined && (
          <>
            <dt>Unfinished receipts</dt>
            <dd>{r.unfinished}</dd>
          </>
        )}
        {r.drain && (
          <>
            <dt>Drain ends by</dt>
            <dd>{r.drain}</dd>
          </>
        )}
      </dl>
    </article>
  );
}
function Composer({ send, row }: { send: NonNullable<Thread["send"]>; row: Row }): JSX.Element {
  const { form, alternate, numbered, closed } = send;
  const writing =
    form && !form.readOnly && (form.state === "write" || form.state === "invalid" || form.state === "reference");
  return (
    <section
      data-tree-send=""
      aria-label={writing ? `Write to ${row.path}` : row.retired ? "Earlier message" : "New message"}
    >
      {send.recovery && (
        <template
          data-earlier={send.recovery.prefix}
          data-numbered={numbered ? "yes" : "no"}
          data-blocked={standingInvitePattern}
        >
          <form method="post" action={numbered ? `${send.latest}&address=position` : send.latest} class="earlier-send">
            <input type="hidden" name="command" />
            <input type="hidden" name="csrf" value={send.recovery.check.reveal()} />
            <input type="hidden" name="attempt" value="" />
            <input type="hidden" name="kind" />
            <input type="hidden" name="reference" />
            <input type="hidden" name="body" />
            <strong>Earlier send unconfirmed</strong>
            <p dir="auto"></p>
            <button type="submit" name="action" value="previous">
              Check result
            </button>
          </form>
        </template>
      )}
      {!writing && (!row.retired || form) && (
        <h3>
          {row.retired || form?.readOnly ? "Message to" : "Write to"} {row.path}
        </h3>
      )}
      {form && (
        <p class="reply-destination">
          {numbered
            ? "Position · A later holder can receive this message."
            : `Only ${form.label}. A replacement won’t receive this message.`}
        </p>
      )}
      {!row.retired && closed && form && !form.readOnly && (
        <p role="status">Workspace closed. Your message will wait for reopening.</p>
      )}
      {send.unconfirmed && <p role="status">Send unconfirmed. Check the result before sending again.</p>}
      {form ? (
        <Reply model={form} send={send} recipient={row.path} colour={row.colour} />
      ) : (
        !row.retired && (
          <p>{numbered ? "This position cannot receive a message." : "No current session is available to message."}</p>
        )
      )}
      {!row.retired && form?.readOnly && (
        <a class="tree-thread" href={send.latest}>
          {form.state === "sent" ? "Write another message" : "Choose a recipient again"}
        </a>
      )}
      {!row.retired && alternate && !form?.readOnly && (
        <a class="tree-thread" href={alternate}>
          {numbered ? "Back to current session" : "Write to the position instead"}
        </a>
      )}
    </section>
  );
}
function History({ thread: t, row }: { thread: Thread; row: Row | undefined }): JSX.Element {
  return (
    <div class="tree-history mail-detail">
      <header class="tree-title">
        <h2>With me · {t.title}</h2>
        {row && (
          <a class="tree-thread" href={row.href}>
            <span aria-hidden="true">ⓘ </span>Position details
          </a>
        )}
      </header>
      {row && (
        <p>
          {row.state} · Position ID {row.id}
        </p>
      )}
      {t.toggle && (
        <p>
          {t.toggle.included ? "Including subteams" : "This team only"} ·{" "}
          <a class="tree-thread" href={t.toggle.href}>
            {t.toggle.included ? "Exclude subteams" : "Include subteams"}
          </a>
        </p>
      )}
      <div class="thread">
        {t.latest && (
          <a class="tree-thread" href={t.latest}>
            Latest
          </a>
        )}
        {t.empty && <p role="status">{t.empty}</p>}
        {t.older && (
          <a class="tree-thread thread-page" href={t.older}>
            Older
          </a>
        )}
        {t.messages.map((mail) => (
          <Message key={mail.id} mail={mail} thread={{ current: false, done: undefined, retry: undefined }} />
        ))}
      </div>
      {t.send && row && <Composer send={t.send} row={row} />}
    </div>
  );
}
export function TeamTree({ model: m }: { model: TreeModel }): JSX.Element {
  return (
    <div
      class="workspace-tree frame"
      data-controller="tree"
      data-action="click->tree#remember focusin->tree#focus pageshow@window->tree#returned"
      data-turbo="false"
      data-selected={m.selected?.id ?? (m.thread ? "scope" : undefined)}
    >
      <Sidebar
        help={
          <p>
            Open a name for With me or an initial for details. A filled dot means present. An outer ring means
            listening. A clock marks waiting mail or a lapse. ↑ means May direct.
          </p>
        }
        find={m.workspace}
        inbox={m.inbox}
        person={m.person}
        updated={m.at}
        home={!m.selected && !m.thread}
      >
        <nav aria-label="Teams" tabindex={-1}>
          <header class="tree-heading">
            <h1>
              {" "}
              <a
                id="workspace-history"
                class="tree-scope"
                aria-current={m.thread?.branch === "" ? "page" : undefined}
                href={m.all}
              >
                <span class="tree-tile" aria-hidden="true">
                  {Array.from(m.workspace)[0]}
                </span>
                <span class="tree-only">With me · </span>
                {m.workspace}
              </a>
            </h1>
            {!m.selected && !m.thread && (
              <a href={m.refresh} data-tree-refresh="">
                Refresh
              </a>
            )}
            {m.closed && <p class="tree-warning">Workspace closed {m.closed}</p>}
            {m.missing && <p role="status">{m.missing}</p>}
          </header>
          <a class="tree-skip" href="#position-detail">
            Skip to details
          </a>
          <ul>
            {m.branches.map((branch) => (
              <Section key={branch.id} branch={branch} active={m.selected ? undefined : m.thread?.branch} />
            ))}
          </ul>
        </nav>
      </Sidebar>
      <section id="position-detail" aria-label={m.thread ? "With me" : "Position details"} tabindex={-1}>
        {m.selected || m.thread ? (
          <>
            <div class="tree-actions">
              <Menu />
              <a class="tree-back" href={m.back}>
                Back to teams
              </a>
              <a href={m.refresh} data-tree-refresh="">
                Refresh
              </a>
            </div>
            {m.thread ? <History thread={m.thread} row={m.selected} /> : m.selected && <Detail row={m.selected} />}
          </>
        ) : (
          <div class="tree-intro">
            <h2>Teams · {m.workspace}</h2>
            <p>Choose a name to read With me, or a position’s initial for details.</p>
          </div>
        )}
      </section>
    </div>
  );
}
