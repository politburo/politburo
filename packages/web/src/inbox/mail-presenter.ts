import { type PersonalMail, visibleLine } from "@politburo/core";
import type { MailProps } from "../design-system/mail.tsx";
export const reasons = {
  hand_over: "The session handed over.",
  owner_ended: "The drain was ended.",
  no_session: "No session was available.",
  drain_expired: "The drain expired.",
  session_replaced: "A new session replaced this one.",
  replaced: "The session was replaced.",
  collection_expired: "The collection deadline passed.",
};
export function shortName(key: string | undefined): string {
  return key?.split("/").at(-1) ?? "Unknown position";
}

export function letter(entry: PersonalMail, context: { readonly closed: boolean; readonly today: string }): MailProps {
  const { closed, today } = context;
  const returned = entry.state === "returned";
  const sender = returned
    ? "You"
    : entry.sender.kind === "person"
      ? entry.sender.person
      : (entry.key ?? "Unknown position");
  const generation = returned
    ? entry.generation
    : entry.sender.kind === "position"
      ? entry.sender.generation
      : undefined;
  const from = returned ? `You → ${entry.key ?? "Unknown position"}` : `${sender} → you`;
  const short = !returned && entry.sender.kind === "position" ? shortName(entry.key) : sender;
  return {
    id: `mail-${entry.workspace.length}-${entry.workspace}-${entry.delivery}`,
    from: visibleLine(from),
    sender: visibleLine(short),
    ...(generation === undefined ? {} : { generation }),
    ...(!returned && entry.sender.kind === "position" && entry.currentSenderRole
      ? {
          currentSenderRole: entry.currentSenderRole,
          ...(entry.currentSenderListening === undefined
            ? {}
            : { currentSenderListening: entry.currentSenderListening }),
        }
      : {}),
    where: visibleLine(`${entry.workspace} / ${entry.topology}`),
    ...mailTime(entry.cursor.at, today),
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
export function mailTime(at: number, today: string): Pick<MailProps, "time" | "shortTime"> {
  const date = new Date(at);
  const time = Number.isFinite(date.valueOf()) ? date.toISOString() : "";
  const day = time.slice(0, 10);
  return {
    time,
    shortTime:
      today === day ? time.slice(11, 16) : Date.parse(today) - Date.parse(day) === 86400000 ? "Yesterday" : day,
  };
}

const utcDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export function listTime(time: string, today: string): string {
  if (!time) return "";
  const day = time.slice(0, 10);
  if (today === day) return time.slice(11, 16);
  if (Date.parse(today) - Date.parse(day) === 86400000) return `Yesterday ${time.slice(11, 16)}`;
  return utcDay.format(new Date(time)) + (today.slice(0, 4) === day.slice(0, 4) ? "" : ` ${day.slice(0, 4)}`);
}
