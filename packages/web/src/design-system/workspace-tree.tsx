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
  return (
    <li>
      <a class="position-link" href={r.href} id={`position-${r.id}`} aria-current={r.selected ? "page" : undefined}>
        <span class="mail-avatar" data-role-colour={r.colour || undefined} aria-hidden="true">
          {r.name[0]?.toUpperCase()}
        </span>
        <strong>{r.name}</strong>
        <span class="position-meta">
          {r.role} · {r.state}
        </span>
        {r.retired && <span>{r.path}</span>}
        <span>
          {r.listening} · {r.presence}
        </span>
        {r.unread > 0 && <span>{r.unread} unread</span>}
        {r.reason && <strong class="tree-warning">{r.reason}</strong>}
      </a>
    </li>
  );
}
function Section({ branch: b, active }: { branch: Branch; active: string | undefined }): JSX.Element {
  const [first, ...rest] = b.alerts;
  return (
    <li>
      <details data-action="toggle->tree#toggle" open={!b.retired || b.rows.some((r) => r.selected)} data-branch={b.id}>
        <summary>
          <strong>{b.name}</strong>
          {first && (
            <span class="branch-alerts tree-warning">
              {b.retired
                ? b.alerts.map((a, i) => <span key={b.rows[i]?.id}>{a}</span>)
                : `${first}${rest.length ? ` and ${rest.length} more` : ""}`}
            </span>
          )}
        </summary>
        {b.thread && (
          <a
            class="tree-scope"
            id={`scope-${b.id}`}
            aria-label={`With me · ${b.id}`}
            aria-current={active === b.id ? "page" : undefined}
            href={b.thread}
          >
            With me
          </a>
        )}
        <ul class="branch-contents">
          {b.rows.map((row) => (
            <Position key={row.id} row={row} />
          ))}
          {b.groups.map((g) => (
            <li class="position-group" key={g.name}>
              <div>Group · {g.name}</div>
              <div class="position-meta">
                {g.occupied} of {g.ceiling} occupied · {g.role}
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
      <p class="position-meta">{r.parent}</p>
      <h2>{r.name}</h2>
      <a class="tree-thread" href={r.thread}>
        With me
      </a>
      <p>
        {r.role} · {r.state}
      </p>
      {r.grants.map((grant) => (
        <p key={grant}>{grant}</p>
      ))}
      {r.reason && <p class="tree-warning">{r.reason}</p>}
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
      <h2>With me · {t.title}</h2>
      {row && (
        <p>
          {row.state} · Position ID {row.id} ·{" "}
          <a class="tree-thread" href={row.href}>
            Position details
          </a>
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
      <Sidebar inbox={m.inbox} person={m.person} updated={m.at} home={!m.selected && !m.thread}>
        <nav aria-label="Teams" tabindex={-1}>
          <header class="tree-heading">
            <h1>Teams · {m.workspace}</h1>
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
          <a
            id="workspace-history"
            class="tree-scope"
            aria-current={m.thread?.branch === "" ? "page" : undefined}
            href={m.all}
          >
            With me · {m.workspace}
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
          <p>Choose a position to see its details.</p>
        )}
      </section>
    </div>
  );
}
