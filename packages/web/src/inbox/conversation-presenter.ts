import { type DeliveryId, visibleLine } from "@politburo/core";
import type { ThreadItem, ThreadProps } from "../design-system/conversation.tsx";
import type { MailProps } from "../design-system/mail.tsx";
import { type ConversationView, displayedCopies } from "./conversation.ts";
import { addressColour, presentExchange } from "./exchange-presenter.ts";
import { shortName } from "./mail-presenter.ts";
import { historyValue, inboxPath, type Scope } from "./query.ts";

export function presentConversation(
  view: ConversationView,
  context: { readonly scope: Scope; readonly selected: MailProps; readonly today: string },
): ThreadProps {
  const { scope, selected, today } = context;
  const { selection, conversation, history, retries } = view;
  const anchor = selection.entry;
  const copy = { in: anchor.workspace, delivery: anchor.delivery };
  const where = { ...copy, ...(view.everything ? { everything: "1" } : {}) };
  const name =
    anchor.state === "returned"
      ? shortName(anchor.key)
      : anchor.sender.kind === "position"
        ? selected.sender
        : undefined;
  const focus = name && !view.everything ? visibleLine(name) : undefined;
  const action = inboxPath(scope, {
    ...where,
    conversation: "1",
    ...(history ? { history: historyValue(history) } : {}),
  });
  const remaining = new Map(retries);
  function item(mail: MailProps, delivery: DeliveryId | undefined, current: boolean): ThreadItem {
    if (current && anchor.state !== "returned" && anchor.sender.kind === "position")
      mail = { ...mail, where: visibleLine(`${mail.where} · Position ID ${anchor.sender.position}`) };
    const done = delivery && view.done.get(delivery);
    const retry = delivery && remaining.get(delivery);
    if (delivery) remaining.delete(delivery);
    return { mail, current, ...(done ? { done } : {}), ...(retry ? { retry } : {}) };
  }
  const entries = conversation.entries.map((entry) => {
    const current =
      entry.direction === "incoming"
        ? entry.delivery === anchor.delivery
        : anchor.state === "returned" && entry.deliveries.some((d) => d.delivery === anchor.delivery);
    const colour = addressColour(entry, conversation.entries);
    return item(
      {
        ...presentExchange(entry, selected.where, today, current ? selected : undefined),
        ...(colour ? { addressColour: colour } : {}),
      },
      entry.direction === "incoming" ? entry.delivery : undefined,
      current,
    );
  });
  const pinned = entries.some((e) => e.current)
    ? undefined
    : item(
        {
          ...selected,
          closed: false,
          ...(anchor.state === "returned"
            ? { status: `Returned · ${anchor.taken ? "collected" : "not collected"}` }
            : {}),
        },
        anchor.state === "returned" ? undefined : anchor.delivery,
        true,
      );
  return {
    action,
    ...(view.reply ? { reply: { ...view.reply, action: inboxPath(scope, { reply: "1" }) } } : {}),
    ...(anchor.state === "returned"
      ? { cannotReply: "Returned messages can’t be answered." }
      : anchor.sender.kind === "person"
        ? { cannotReply: "You can’t reply directly to a person here." }
        : {}),
    entries,
    title: focus ?? "With me",
    ...(focus
      ? {
          wider: {
            label: `Everything with me in ${anchor.topology}`,
            href: inboxPath(scope, { ...copy, everything: "1" }),
          },
        }
      : {}),
    where: selected.where,
    closed: conversation.closedAt !== undefined,
    ...(view.notice ? { notice: view.notice } : {}),
    ...(pinned ? { pinned } : {}),
    ...(view.receive
      ? {
          receive: view.receive,
          fresh: [...displayedCopies(view).values()].filter((state) => state === "created" || state === "handed_over")
            .length,
        }
      : {}),
    retries: [...remaining].map(([delivery, choice]) => ({ delivery, choice })),
    ...(conversation.older ? { older: inboxPath(scope, { ...where, history: historyValue(conversation.older) }) } : {}),
    ...(history ? { latest: inboxPath(scope, where) } : {}),
  };
}
