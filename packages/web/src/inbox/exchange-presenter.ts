import { type InboxState, unreachable, visibleLine } from "@politburo/core";
import type { MailProps } from "../design-system/mail.tsx";
import type { BrowserEntry } from "./conversation.ts";
import { mailTime, reasons, shortName } from "./mail-presenter.ts";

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

// Use only the roles visible in this read. A short name can refer to
// different positions, even within one workspace.
export function addressColour(entry: BrowserEntry, entries: readonly BrowserEntry[]): number | undefined {
  if (entry.direction !== "outgoing" || (entry.to.kind !== "session" && entry.to.kind !== "position")) return undefined;
  const position = entry.to.position;
  for (const other of entries) {
    if (
      other.direction === "incoming" &&
      other.topology === entry.topology &&
      other.sender.kind === "position" &&
      other.sender.position === position &&
      other.currentSenderRole
    )
      return 1 + (other.currentSenderRole.index % 8);
  }
  return undefined;
}

export function presentExchange(entry: BrowserEntry, where: string, today: string, selected?: MailProps): MailProps {
  const common = {
    author: entry.direction === "outgoing" ? "self" : JSON.stringify([entry.topology, entry.sender]),
    id: `thread-${entry.sequence}`,
    where,
    text: entry.body,
    closed: false,
    directive: entry.kind === "direct",
    ...mailTime(entry.createdAt, today),
    ...(entry.reference === undefined ? {} : { reference: entry.reference }),
  };
  if (entry.direction === "outgoing") {
    return {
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
    };
  }
  const sender = entry.sender.kind === "person" ? entry.sender.person : (entry.key ?? "Unknown position");
  return {
    ...common,
    sender: selected ? selected.sender : visibleLine(entry.sender.kind === "position" ? shortName(entry.key) : sender),
    from: selected ? selected.from : visibleLine(`${sender} → you`),
    status: status[entry.state],
    ...(entry.sender.kind === "position" ? { generation: entry.sender.generation } : {}),
    ...(entry.sender.kind === "position" && entry.currentSenderRole
      ? { currentSenderRole: entry.currentSenderRole }
      : {}),
    ...(entry.recipient.kind === "person" ? { role: entry.recipient.role } : {}),
    others: entry.otherRecipients,
  };
}
