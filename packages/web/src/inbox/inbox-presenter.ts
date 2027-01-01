import { type PersonalDelivery, type PersonalMail, type Secret, visibleLine } from "@politburo/core";
import type { InboxProps } from "../design-system/inbox.tsx";
import type { MailProps } from "../design-system/mail.tsx";
import type { InboxPage } from "./combined.ts";
import { inboxPath, type Scope } from "./query.ts";

export type Choice = { readonly command: string; readonly csrf: Secret<string> };
export type InboxView = {
  readonly person: string;
  readonly page: InboxPage;
  readonly scope: Scope;
  readonly unconfirmed: readonly string[];
  readonly choices: ReadonlyMap<PersonalMail, Choice>;
  readonly selection?: PersonalDelivery | "unavailable" | "uncertain";
};
const reasons = {
  hand_over: "The session handed over.",
  owner_ended: "The drain was ended.",
  no_session: "No session was available.",
  drain_expired: "The drain expired.",
  session_replaced: "A new session replaced this one.",
  replaced: "The session was replaced.",
  collection_expired: "The collection deadline passed.",
};
function letter(entry: PersonalMail, closed: boolean, today: string): MailProps {
  const returned = entry.state === "returned";
  const sender = returned
    ? "You"
    : entry.sender.kind === "person"
      ? entry.sender.person
      : (entry.key ?? entry.sender.position);
  const generation = returned
    ? entry.generation
    : entry.sender.kind === "position"
      ? entry.sender.generation
      : undefined;
  const from = returned ? `You → ${entry.recipient}` : `${sender} → you`;
  const short = !returned && entry.sender.kind === "position" ? (sender.split("/").at(-1) ?? sender) : sender;
  const date = new Date(entry.cursor.at);
  const time = Number.isFinite(date.valueOf()) ? date.toISOString() : "";
  const day = time.slice(0, 10);
  return {
    id: `mail-${entry.workspace.length}-${entry.workspace}-${entry.delivery}`,
    from: visibleLine(from),
    sender: visibleLine(short),
    ...(generation === undefined ? {} : { generation }),
    where: visibleLine(`${entry.workspace} / ${entry.topology}`),
    time,
    shortTime:
      today === day ? time.slice(11, 16) : Date.parse(today) - Date.parse(day) === 86400000 ? "Yesterday" : day,
    status: returned
      ? "Returned"
      : entry.state === "done"
        ? "Done with message"
        : entry.state === "receipt_acked"
          ? "Received"
          : "New",
    closed,
    directive: entry.kind === "direct",
    text: entry.body,
    ...(entry.reference === undefined ? {} : { reference: entry.reference }),
    ...(returned
      ? { reason: reasons[entry.reason] }
      : entry.recipient.kind === "person"
        ? { role: entry.recipient.role }
        : {}),
  };
}
export function presentInbox(view: InboxView, now: Date): InboxProps {
  const today = now.toISOString().slice(0, 10);
  const { page, selection } = view;
  const allowed = new Set([...page.admitted, ...view.unconfirmed]);
  const permitted = (boundaries: Scope["before"]) => new Map([...boundaries].filter(([name]) => allowed.has(name)));
  const scope: Scope = {
    before: permitted(view.scope.before),
    ...(view.scope.topology ? { topology: view.scope.topology } : {}),
    ...(view.scope.workspace && allowed.has(view.scope.workspace) ? { workspace: view.scope.workspace } : {}),
  };
  const back = inboxPath(scope);
  const rows = page.entries.map((entry, i) => {
    const mail = letter(entry, page.answers.get(entry.workspace)?.closedAt !== undefined, today);
    const to = entry.state === "returned" ? visibleLine(entry.recipient) : undefined;
    const choice = view.choices.get(entry);
    const action = inboxPath(scope, { in: entry.workspace, delivery: entry.delivery });
    const label = mail.status === "New" ? "Open and receive · Opening this New message records receipt" : "Open";
    return {
      mail: to ? { ...mail, sender: to } : mail,
      name: `${label} · ${to ? `To ${to}` : mail.from} · ${mail.where} · ${i + 1}`,
      action,
      ...(choice ? { choice } : {}),
    };
  });
  const selected =
    selection === "unavailable"
      ? "This message is unavailable."
      : selection === "uncertain"
        ? "Receipt unconfirmed. Check your inbox before trying again."
        : selection
          ? letter(selection.entry, selection.closedAt !== undefined, today)
          : undefined;
  return {
    person: visibleLine(view.person),
    unread: page.unread,
    warning: page.missing.length > 0 || !page.admitted.length,
    workspaces: page.admitted,
    topology: scope.topology ?? "",
    workspace: scope.workspace ?? "",
    retry: inboxPath(scope, { retry: "1" }),
    back,
    rows,
    unconfirmed: view.unconfirmed,
    ...(page.more ? { older: inboxPath({ ...scope, before: permitted(page.older) }) } : {}),
    ...(rows.length
      ? {}
      : { empty: page.admitted.length ? "No matching mail in workspaces that answered" : "Couldn’t load mail" }),
    ...(selected ? { selected } : {}),
  };
}
