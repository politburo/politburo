import { type PersonalDelivery, type PersonalMail, type Secret, visibleLine } from "@politburo/core";
import type { InboxProps } from "../design-system/inbox.tsx";
import { emptyInbox, formatUnread } from "../design-system/unread.js";
import { treePath } from "../workspace-tree/query.ts";
import type { InboxPage } from "./combined.ts";
import type { ConversationView } from "./conversation.ts";
import { presentConversation } from "./conversation-presenter.ts";
import { letter, listTime, shortName } from "./mail-presenter.ts";
import { inboxPath, type Scope } from "./query.ts";

export type Choice = { readonly command: string; readonly csrf: Secret<string> };
export type InboxView = {
  readonly person: string;
  readonly page: InboxPage;
  readonly scope: Scope;
  readonly owner?: boolean;
  readonly continuity?: string;
  readonly choices: ReadonlyMap<PersonalMail, Choice>;
  readonly exchange?: ConversationView;
  readonly recovery?: NonNullable<InboxProps["recovery"]>;
  readonly selection?: PersonalDelivery | "unavailable" | "uncertain";
};
export function presentInbox(view: InboxView, now: Date): InboxProps {
  const today = now.toISOString().slice(0, 10);
  const { page, selection } = view;
  const allowed = new Set([...page.admitted, ...page.missing]);
  const permitted = (boundaries: Scope["before"]) => new Map([...boundaries].filter(([name]) => allowed.has(name)));
  const scope: Scope = {
    before: permitted(view.scope.before),
    ...(view.scope.segment
      ? { segment: view.scope.segment }
      : view.scope.combined || view.scope.before.size
        ? { combined: true as const }
        : {}),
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
    const original = letter(entry, { closed: page.answers.get(entry.workspace)?.closedAt !== undefined, today });
    const mail = { ...original, shortTime: listTime(original.time, today) };
    const to = entry.state === "returned" ? visibleLine(shortName(entry.key)) : undefined;
    const recipient =
      entry.state === "returned"
        ? page.entries.find(
            (other) =>
              other.workspace === entry.workspace &&
              other.topology === entry.topology &&
              other.state !== "returned" &&
              other.sender.kind === "position" &&
              other.sender.position === entry.recipient &&
              other.currentSenderRole,
          )?.currentSenderRole
        : undefined;
    const choice = view.choices.get(entry);
    const listener =
      mail.currentSenderListening === undefined
        ? ""
        : mail.currentSenderListening
          ? " · Current session listening"
          : " · Current session not listening";
    const action = inboxPath(scope, { in: entry.workspace, delivery: entry.delivery });
    const label = mail.status === "New" ? "Open and receive · Opening this New message records receipt" : "Open";
    return {
      mail: to ? { ...mail, sender: to, ...(recipient ? { currentSenderRole: recipient } : {}) } : mail,
      name: `${label} · ${to ? `To ${to}` : mail.from} · ${mail.where} · ${i + 1}${listener}`,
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
  const count = formatUnread(
    page.count.kind === "unavailable" ? undefined : page.count.unread,
    page.count.kind !== "known",
    page.missing.map((name) => visibleLine(name)),
  );
  return {
    person: visibleLine(view.person),
    updated: now.toISOString(),
    ...(view.continuity ? { continuity: view.continuity } : {}),
    owner: view.owner === true,
    ...(page.count.kind === "unavailable" ? {} : { unread: page.count.unread }),
    badge: count.badge,
    badgeLabel: count.badgeLabel,
    warning: page.count.kind !== "known",
    workspaces: page.admitted,
    teams: page.admitted.map((name) => ({ name: visibleLine(name), href: treePath(name) })),
    topology: scope.topology ?? "",
    workspace: scope.workspace ?? "",
    retry: inboxPath(navigation, { retry: "1" }),
    back,
    segment: scope.segment ?? (scope.combined ? "combined" : "open"),
    openList: inboxPath({ ...navigation, before: new Map(), segment: "open" }),
    doneList: inboxPath({ ...navigation, before: new Map(), segment: "done" }),
    clear: inboxPath({ before: new Map(), segment: scope.segment ?? "open" }),
    rows,
    unconfirmed: page.missing,
    ...(page.more ? { older: inboxPath({ ...scope, before: permitted(page.older) }) } : {}),
    ...(rows.length
      ? {}
      : {
          empty:
            page.count.kind === "unavailable"
              ? "Couldn’t load mail"
              : page.count.kind === "known"
                ? emptyInbox(
                    Boolean(view.scope.workspace || view.scope.topology || view.scope.before.size || scope.combined),
                    scope.segment === "done",
                  )
                : "No matching mail in workspaces that answered",
        }),
    ...(selected ? { selected } : {}),
    ...(view.recovery ? { recovery: { ...view.recovery, action: inboxPath(navigation, { reply: "1" }) } } : {}),
    ...(view.exchange && typeof selected === "object"
      ? { thread: presentConversation(view.exchange, { scope, selected, today }) }
      : {}),
  };
}
