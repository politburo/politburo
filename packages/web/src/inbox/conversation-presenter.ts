import { type DeliveryId, type InboxState, unreachable, visibleLine } from "@politburo/core";
import type { ThreadItem, ThreadProps } from "../design-system/conversation.tsx";
import type { MailProps } from "../design-system/mail.tsx";
import type { BrowserEntry, ConversationView } from "./conversation.ts";
import { mailTime, reasons, shortName } from "./mail-presenter.ts";
import { historyValue, inboxPath, type Scope } from "./query.ts";

type Sent = Extract<BrowserEntry, { direction: "outgoing" }>;
const status: Record<InboxState, string> = {
  created: "New",
  handed_over: "New",
  receipt_acked: "Received",
  done: "Done with message",
};
function address(to: Sent["to"], key = "Unknown position"): string {
  switch (to.kind) {
    case "position":
      return key;
    case "session":
      return `${key} · generation ${to.generation}`;
    case "person_role":
      return to.role;
    case "people":
      return to.roles.join(" and ");
    case "team":
      return `Team ${to.team}`;
    case "group":
      return `Group ${to.group}`;
    case "selection":
      return "Selected sessions";
    default:
      return unreachable(to);
  }
}
function outcome(copy: Sent["deliveries"][number]): string {
  const target = copy.recipient.kind === "person" ? copy.recipient.person : address(copy.recipient, copy.key);
  const generation =
    copy.returnedGeneration === undefined || copy.recipient.kind === "session"
      ? ""
      : ` · generation ${copy.returnedGeneration}`;
  const state =
    copy.state === "returned"
      ? `Returned · ${copy.taken ? "Collected" : "Not collected"} · ${reasons[copy.reason]}`
      : copy.state === "created"
        ? "Sent"
        : copy.state === "handed_over"
          ? "Handed over"
          : status[copy.state];
  return visibleLine(`${target}${generation} · ${state}`);
}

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
    const common = {
      id: `thread-${entry.sequence}`,
      where: selected.where,
      text: entry.body,
      closed: false,
      directive: entry.kind === "direct",
      ...mailTime(entry.createdAt, today),
      ...(entry.reference === undefined ? {} : { reference: entry.reference }),
    };
    if (entry.direction === "outgoing") {
      return item(
        {
          ...common,
          sender: "You",
          from: visibleLine(
            `You → ${entry.to.kind === "session" ? (entry.key ?? "Unknown position") : address(entry.to, entry.key)}`,
          ),
          outgoing: true,
          status:
            entry.deliveries.length === 1 && entry.deliveries[0]?.state === "returned"
              ? `Returned · ${entry.deliveries[0].taken ? "collected" : "not collected"}`
              : entry.deliveries.some((d) => d.state === "returned")
                ? "Sent · Includes returns"
                : "Sent",
          outcomes: entry.deliveries.map(outcome),
        },
        undefined,
        current,
      );
    }
    const sender = entry.sender.kind === "person" ? entry.sender.person : (entry.key ?? "Unknown position");
    return item(
      {
        ...common,
        sender: current
          ? selected.sender
          : visibleLine(entry.sender.kind === "position" ? shortName(entry.key) : sender),
        from: current ? selected.from : visibleLine(`${sender} → you`),
        status: status[entry.state],
        ...(entry.sender.kind === "position" ? { generation: entry.sender.generation } : {}),
        ...(entry.sender.kind === "position" && entry.currentSenderRole
          ? { currentSenderRole: entry.currentSenderRole }
          : {}),
        ...(entry.recipient.kind === "person" ? { role: entry.recipient.role } : {}),
        others: entry.otherRecipients,
      },
      entry.delivery,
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
    ...(view.receive ? { receive: view.receive } : {}),
    retries: [...remaining].map(([delivery, choice]) => ({ delivery, choice })),
    ...(conversation.older ? { older: inboxPath(scope, { ...where, history: historyValue(conversation.older) }) } : {}),
    ...(history ? { latest: inboxPath(scope, where) } : {}),
  };
}
