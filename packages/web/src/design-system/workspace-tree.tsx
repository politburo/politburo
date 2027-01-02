import type { JSX } from "hono/jsx/jsx-runtime";

export type Row = {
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
  id: string;
  name: string;
  alerts: string[];
  children: Branch[];
  rows: Row[];
  retired: boolean;
  groups: { name: string; role: string; occupied: number; ceiling: number; rows: Row[] }[];
};
export type TreeModel = {
  workspace: string;
  at: string;
  closed: string | undefined;
  inbox: string;
  back: string;
  refresh: string;
  missing: boolean;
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
function Section({ branch: b }: { branch: Branch }): JSX.Element {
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
            <Section key={branch.id} branch={branch} />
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
export function TeamTree({ model: m }: { model: TreeModel }): JSX.Element {
  return (
    <div
      class="workspace-tree"
      data-controller="tree"
      data-action="click->tree#remember focusin->tree#focus pageshow@window->tree#returned"
      data-turbo="false"
      data-selected={m.selected?.id}
    >
      <header>
        <a href={m.inbox}>Inbox</a>
        <h1>Teams · {m.workspace}</h1>
        <a href={m.refresh} data-tree-refresh="">
          Refresh
        </a>
        <p>As of {m.at}</p>
        {m.closed && <p class="tree-warning">Workspace closed {m.closed}</p>}
        {m.missing && <p role="status">Position no longer available</p>}
      </header>
      <nav aria-label="Teams" tabindex={-1}>
        <a class="tree-skip" href="#position-detail">
          Skip to details
        </a>
        <ul>
          {m.branches.map((branch) => (
            <Section key={branch.id} branch={branch} />
          ))}
        </ul>
      </nav>
      <section id="position-detail" aria-label="Position details" tabindex={-1}>
        {m.selected ? (
          <>
            <a class="tree-back" href={m.back}>
              Back to teams
            </a>
            <Detail row={m.selected} />
          </>
        ) : (
          <p>Choose a position to see its details.</p>
        )}
      </section>
    </div>
  );
}
