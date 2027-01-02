import { standingInvitePattern } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";
import { BackArrow, Exchange, ThreadFace } from "./conversation.tsx";
import { Menu, Sidebar } from "./frame.tsx";
import type { MailProps } from "./mail.tsx";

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
type FactTime = { iso: string; exact: string; span: string; label: string };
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
  asked: FactTime | undefined;
  heardAgo?: string;
  heard: FactTime | undefined;
  drain: FactTime | undefined;
  waiting: FactTime | undefined;
  retired: boolean;
  selected: boolean;
  held: boolean;
};
export type Branch = {
  thread?: string;
  id: string;
  name: string;
  alerts: Row[];
  children: Branch[];
  rows: Row[];
  retired: boolean;
  groups: { name: string; role: string; occupied: number; ceiling: number; rows: Row[] }[];
};
export type TreeModel = {
  detailsPage: boolean;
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
function ClockIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 4v4l3 2" />
    </svg>
  );
}
function Clock({ row: r }: { row: Row }): JSX.Element {
  return (
    <span class="tree-warning" title={r.reason}>
      <ClockIcon />
      <span class="tree-only">{r.reason} </span>
      {r.warning}
    </span>
  );
}
function Position({ row: r }: { row: Row }): JSX.Element {
  const contact = `${r.listening} · ${r.presence}`;
  return (
    <li data-find={r.path}>
      <a class="position-link" href={r.thread} id={`position-${r.id}`} aria-current={r.selected ? "page" : undefined}>
        <span
          class="mail-avatar"
          data-role-colour={(r.held && r.colour) || undefined}
          title={contact}
          aria-hidden="true"
        >
          {Array.from(r.name)[0]?.toUpperCase()}
          {r.held && <span class="tree-dot" data-listening={r.listening === "Listening" ? "" : undefined} />}
        </span>
        <span>
          {r.retired ? r.path : r.name}
          {r.grants.length > 0 && (
            <span role="img" aria-label="May direct">
              {" "}
              ↑
            </span>
          )}
          <span class="tree-only">
            {" "}
            · {r.role} · {r.state} · {contact}
          </span>
        </span>
        {r.warning ? <Clock row={r} /> : r.unread > 0 && <span class="position-meta">{r.unread} unread</span>}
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
              {b.alerts.map((row) => (
                <span key={row.id}>
                  <span aria-hidden="true">{row.name} · </span>
                  <span class="tree-only">{row.path} · </span>
                  <Clock row={row} />
                </span>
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
function Moment({
  value,
  fallback,
  duration,
}: {
  value: FactTime | undefined;
  fallback?: string;
  duration?: boolean;
}): JSX.Element {
  return value ? (
    <time datetime={value.iso} title={value.exact}>
      {duration ? value.span : value.label}
    </time>
  ) : (
    <span>{fallback}</span>
  );
}
function Attention({ row: r }: { row: Row }): JSX.Element {
  const lapse = r.warning === "Lapsed";
  return (
    <div class="position-attention">
      <strong>
        <ClockIcon />{" "}
        {lapse ? (
          "Listening lapsed"
        ) : (
          <>
            {r.unread} unread
            {r.waiting && (
              <>
                {" "}
                for <Moment value={r.waiting} duration />
              </>
            )}
          </>
        )}
      </strong>
      {r.held && (
        <p>
          {lapse ? (
            "It has not asked again since."
          ) : r.asked ? (
            <>
              Last asked for mail <Moment value={r.asked} />.
            </>
          ) : (
            "It has never asked for mail."
          )}{" "}
          Open its session and ask it to check.
        </p>
      )}
    </div>
  );
}
function Detail({ row: r, panel }: { row: Row; panel?: boolean }): JSX.Element {
  return (
    <article>
      <div class="position-actions">
        {panel ? (
          <button type="button" data-action="tree#dismiss" aria-label="Close position details" title="Close">
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" stroke-width="2">
              <path d="M4 4l12 12M16 4 4 16" />
            </svg>
          </button>
        ) : (
          <a class="tree-thread" href={r.thread}>
            With me
          </a>
        )}
      </div>
      <header class="position-head">
        <span class="mail-avatar" data-role-colour={(r.held && r.colour) || undefined} aria-hidden="true">
          {Array.from(r.name)[0]?.toUpperCase()}
          {r.held && <span class="tree-dot" data-listening={r.listening === "Listening" ? "" : undefined} />}
        </span>
        <h2 data-role-colour={r.colour || undefined}>{r.name}</h2>
        <p class="position-meta">{r.parent}</p>
        <div>
          {positionStatus(r)}
          <span class="tree-only"> · {r.presence}</span>
        </div>
      </header>
      {r.reason && <Attention row={r} />}
      <dl>
        <dt>Role</dt>
        <dd>{r.role}</dd>
        <dt>Last heard</dt>
        <dd>
          <Moment value={r.heard} fallback={r.retired ? "Unavailable" : "Never heard"} />
        </dd>
        <dt>Last asked</dt>
        <dd>
          <Moment value={r.asked} fallback={r.retired ? "Unavailable" : "Never asked"} />
        </dd>
        <dt>Unread</dt>
        <dd>
          {r.unread}
          {r.waiting && r.unread > 0 && (
            <>
              , oldest <Moment value={r.waiting} duration />
            </>
          )}
        </dd>
        {r.unfinished !== undefined && (
          <>
            <dt>Unfinished receipts</dt>
            <dd>{r.unfinished}</dd>
          </>
        )}
        {r.drain && (
          <>
            <dt>Drain ends by</dt>
            <dd>
              <Moment value={r.drain} />
            </dd>
          </>
        )}
        {r.generation !== undefined && (
          <>
            <dt>Generation</dt>
            <dd>{r.generation}</dd>
          </>
        )}
        <dt>Position ID</dt>
        <dd>{r.id}</dd>
        {r.held && r.state === "Draining" && (
          <>
            <dt>State</dt>
            <dd>{r.state}</dd>
          </>
        )}
      </dl>
      {r.grants.map((grant) => (
        <p key={grant}>{grant}</p>
      ))}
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
      {(form || alternate) && (
        <p class="reply-destination">
          {form &&
            (numbered
              ? "Position · A later holder can receive this message."
              : form.readOnly || row.retired
                ? `Only ${form.label}. A replacement won’t receive this message.`
                : `Only ${form.label} receives this.`)}
          {!row.retired && alternate && !form?.readOnly && (
            <>
              {" "}
              <a class="tree-thread" href={alternate}>
                {numbered ? "Back to current session" : "Write to the position instead"}
              </a>
            </>
          )}
        </p>
      )}
    </section>
  );
}
export function positionStatus(row: Row): string {
  if (!row.held) return row.state;
  return row.heardAgo ? `${row.listening} · last heard ${row.heardAgo}` : row.listening;
}

function History({ thread: t, row, back }: { thread: Thread; back: string; row: Row | undefined }): JSX.Element {
  return (
    <div class="tree-history mail-detail">
      <header class="thread-bar">
        <a class="tree-back" href={back} aria-label="Back to teams">
          <BackArrow />
        </a>
        <ThreadFace
          name={row?.name ?? t.title}
          colour={row?.held ? row.colour : undefined}
          listening={row?.held ? row.listening === "Listening" : undefined}
        />
        <div>
          <h2 class="mail-address" data-role-colour={row?.held ? row.colour : undefined}>
            {row ? (
              <>
                <span>{row.parent} / </span>
                {row.name}
              </>
            ) : (
              t.title
            )}
          </h2>
          {row && <div class="thread-scope">{positionStatus(row)}</div>}
        </div>
        {row && (
          <a
            class="tree-thread thread-info"
            data-position-info=""
            href={row.href}
            aria-label="Position details"
            title="Position details"
          >
            ⓘ
          </a>
        )}
        {t.toggle && (
          <p>
            {t.toggle.included ? "Including subteams" : "This team only"} ·{" "}
            <a class="tree-thread" href={t.toggle.href}>
              {t.toggle.included ? "Exclude subteams" : "Include subteams"}
            </a>
          </p>
        )}
      </header>
      <div class="thread">
        {t.messages.length > 0 && (
          <a href="#newest-copy" class="thread-jump">
            Jump to newest message
          </a>
        )}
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
        {t.messages.map((mail, i) => (
          <Exchange
            newest={i === t.messages.length - 1}
            key={mail.id}
            previous={t.messages[i - 1]}
            item={{ mail, current: false }}
          />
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
      data-details-page={m.detailsPage ? "" : undefined}
      data-action="click->tree#remember focusin->tree#focus pageshow@window->tree#returned popstate@window->tree#panelState"
      data-turbo="false"
      data-selected={m.selected?.id ?? (m.thread ? "scope" : undefined)}
    >
      <Sidebar
        help={
          <p>
            Choose a name for With me, then Position details. A filled dot means listening, an open ring means a session
            is not listening and no dot means no session. A clock marks waiting mail or a lapse. ↑ means May direct.
          </p>
        }
        refresh={m.refresh}
        find={m.workspace}
        inbox={m.inbox}
        person={m.person}
        updated={m.at}
        home={!m.selected && !m.thread}
      >
        <nav aria-label="Teams" tabindex={-1}>
          <header class="tree-heading">
            <h1>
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
            {m.thread && m.selected && (
              <dialog
                class="position-panel"
                aria-label="Position details"
                data-action="cancel->tree#dismiss pointerdown->tree#backdrop click->tree#backdrop"
              >
                <Detail row={m.selected} panel />
              </dialog>
            )}
            {m.thread ? (
              <History thread={m.thread} row={m.selected} back={m.back} />
            ) : (
              <>
                <div class="tree-actions">
                  <Menu />
                  <a class="tree-back" href={m.back} aria-label="Back to teams">
                    <BackArrow />
                  </a>
                </div>
                {m.selected && <Detail row={m.selected} />}
              </>
            )}
          </>
        ) : (
          <div class="tree-intro">
            <h2>Teams · {m.workspace}</h2>
            <p>Choose a name to read With me. Open Position details from its conversation.</p>
          </div>
        )}
      </section>
    </div>
  );
}
