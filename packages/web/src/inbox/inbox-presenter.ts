import { type PersonalDelivery, type PersonalMail, type Secret, visibleLine } from "@politburo/core";
import type { InboxProps } from "../design-system/inbox.tsx";
import type { InboxPage } from "./combined.ts";
import type { ConversationView } from "./conversation.ts";
import { presentConversation } from "./conversation-presenter.ts";
import { letter, shortName } from "./mail-presenter.ts";
import { inboxPath, type Scope } from "./query.ts";

export type Choice = { readonly command: string; readonly csrf: Secret<string> };
export type InboxView = {
  readonly person: string;
  readonly page: InboxPage;
  readonly scope: Scope;
  readonly unconfirmed: readonly string[];
  readonly choices: ReadonlyMap<PersonalMail, Choice>;
  readonly exchange?: ConversationView;
  readonly recovery?: NonNullable<InboxProps["recovery"]>;
  readonly selection?: PersonalDelivery | "unavailable" | "uncertain";
};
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
  // A supplied filter narrows navigation even after a refusal. It does not
  // put the name in the workspace picker, counts or unconfirmed list.
  const filter = view.scope.workspace;
  const cursor = filter && view.scope.before.get(filter);
  const navigation: Scope = filter
    ? { ...scope, workspace: filter, before: new Map(cursor ? [[filter, cursor]] : []) }
    : view.recovery
      ? view.scope
      : scope;
  const back = inboxPath(navigation);
  const rows = page.entries.map((entry, i) => {
    const mail = letter(entry, { closed: page.answers.get(entry.workspace)?.closedAt !== undefined, today });
    const to = entry.state === "returned" ? visibleLine(shortName(entry.key)) : undefined;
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
          ? letter(selection.entry, { closed: selection.closedAt !== undefined, today })
          : undefined;
  return {
    person: visibleLine(view.person),
    unread: page.unread,
    warning: page.missing.length > 0 || !page.admitted.length,
    workspaces: page.admitted,
    topology: scope.topology ?? "",
    workspace: scope.workspace ?? "",
    retry: inboxPath(navigation, { retry: "1" }),
    back,
    rows,
    unconfirmed: view.unconfirmed,
    ...(page.more ? { older: inboxPath({ ...scope, before: permitted(page.older) }) } : {}),
    ...(rows.length
      ? {}
      : { empty: page.admitted.length ? "No matching mail in workspaces that answered" : "Couldn’t load mail" }),
    ...(selected ? { selected } : {}),
    ...(view.recovery ? { recovery: { ...view.recovery, action: inboxPath(navigation, { reply: "1" }) } } : {}),
    ...(view.exchange && typeof selected === "object"
      ? { thread: presentConversation(view.exchange, { scope, selected, today }) }
      : {}),
  };
}
