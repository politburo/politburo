import { type PersonalDelivery, type PersonalMail, type Secret, visibleLine } from "@politburo/core";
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
export type Letter = {
  readonly id: string;
  readonly from: string;
  readonly where: string;
  readonly time: string;
  readonly status: string;
  readonly directive: boolean;
  readonly closed: boolean;
  readonly text: string;
  readonly reference?: string;
  readonly role?: string;
  readonly reason?: string;
};
export type Item = { readonly mail: Letter; readonly action: string; readonly choice?: Choice; readonly name: string };
export type Presentation = {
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
  readonly rows: readonly Item[];
  readonly selected?: Letter | string;
};

function letter(entry: PersonalMail, closed: boolean): Letter {
  const returned = entry.state === "returned";
  const from = returned
    ? `You → ${entry.recipient}${entry.generation === undefined ? "" : ` · generation ${entry.generation}`}`
    : entry.sender.kind === "person"
      ? `${entry.sender.person} → you`
      : `${entry.key ?? entry.sender.position} · generation ${entry.sender.generation} → you`;
  const time = new Date(entry.cursor.at);
  return {
    id: `mail-${entry.workspace.length}-${entry.workspace}-${entry.delivery}`,
    from: visibleLine(from),
    where: visibleLine(`${entry.workspace} / ${entry.topology}`),
    time: Number.isFinite(time.valueOf())
      ? `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`
      : "Time unavailable",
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
      ? { reason: `Returned because ${entry.reason.replaceAll("_", " ")}` }
      : entry.recipient.kind === "person"
        ? { role: entry.recipient.role }
        : {}),
  };
}
export function presentInbox(view: InboxView): Presentation {
  const { page, selection } = view;
  const allowed = new Set([...page.admitted, ...view.unconfirmed]);
  const scope: Scope = {
    before: new Map([...view.scope.before].filter(([name]) => allowed.has(name))),
    ...(view.scope.topology ? { topology: view.scope.topology } : {}),
    ...(view.scope.workspace && allowed.has(view.scope.workspace) ? { workspace: view.scope.workspace } : {}),
  };
  const back = inboxPath(scope);
  const rows = page.entries.map((entry, i) => {
    const mail = letter(entry, page.answers.get(entry.workspace)?.closedAt !== undefined);
    const choice = view.choices.get(entry);
    const action = inboxPath(scope, { in: entry.workspace, delivery: entry.delivery });
    const label = mail.status === "New" ? "Open and receive" : "Open";
    return {
      mail,
      name: `${label} · ${mail.from} · ${mail.where} · ${i + 1}`,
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
          ? letter(selection.entry, selection.closedAt !== undefined)
          : undefined;
  return {
    person: visibleLine(view.person),
    unread: page.unread,
    workspaces: page.admitted,
    topology: scope.topology ?? "",
    workspace: scope.workspace ?? "",
    retry: inboxPath(scope, { retry: "1" }),
    back,
    rows,
    unconfirmed: view.unconfirmed,
    ...(page.more ? { older: inboxPath({ ...scope, before: page.older }) } : {}),
    ...(rows.length
      ? {}
      : { empty: page.admitted.length ? "No matching mail in workspaces that answered" : "Couldn’t load mail" }),
    ...(selected ? { selected } : {}),
  };
}
