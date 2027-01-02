import { deliveryId, instant, messageId, Secret } from "@politburo/core";
import type { ReplyView } from "../design-system/reply.tsx";
import type { InboxView } from "../inbox/inbox-presenter.ts";
import { sampleInbox } from "./inbox-samples.ts";
export const replySamples = [
  "unavailable",
  "confirmed",
  "rejected",
  "replaced",
  "person",
  "returned",
  "write",
  "live-thread",
  "live-arrival",
  "long",
  "direct",
  "reference",
  "pending",
  "retry",
  "refused",
  "sent",
] as const;
export function sampleReply(state: (typeof replySamples)[number]): InboxView {
  if (state === "live-thread" || state === "live-arrival") {
    const view = sampleReply("write");
    const exchange = view.exchange;
    if (!exchange) throw new Error("Missing fixed conversation");
    const first = exchange.selection.entry;
    const copy = deliveryId("cover"),
      message = messageId("cover"),
      at = instant(1798796100000);
    if (!copy.ok || !message.ok || !at.ok || first.state === "returned") throw new Error("Invalid fixed arrival");
    const latest = {
      ...first,
      createdAt: at.value,
      cursor: { ...first.cursor, at: at.value, sequence: 3 },
      delivery: copy.value,
      message: message.value,
      body: "The cover is ready for your approval.",
      state: "created" as const,
    };
    const arrived = state === "live-arrival";
    const entries = arrived ? [latest, first] : [first];
    const history = [...exchange.conversation.entries];
    if (arrived) history.push({ ...latest, direction: "incoming", sequence: 4, otherRecipients: 0 });
    return {
      ...view,
      page: { ...view.page, admitted: ["shop"], entries, count: { kind: "known", unread: arrived ? 2 : 1 } },
      choices: new Map(entries.map((mail) => [mail, { command: "", csrf: new Secret("") }])),
      exchange: { ...exchange, conversation: { ...exchange.conversation, entries: history } },
    };
  }
  if (state === "unavailable" || state === "confirmed" || state === "rejected") {
    const recovery = sampleReply("pending").exchange?.reply;
    if (!recovery) throw new Error("Missing pending example");
    const fallback = { ...sampleInbox("empty"), selection: "unavailable" as const };
    if (state === "unavailable") return { ...fallback, recovery };
    const sent = state === "confirmed";
    return {
      ...fallback,
      recovery: {
        ...recovery,
        readOnly: true,
        state: sent ? "sent" : "refused",
        notice: sent ? "Reply sent." : "You don’t have permission to send this reply.",
      },
    };
  }
  if (state === "returned") return sampleInbox("thread-returned");
  const inbox = sampleInbox("thread");
  const exchange = inbox.exchange;
  if (!exchange) throw new Error("Missing fixed conversation");
  if (state === "person") {
    const mail = exchange.selection.entry;
    if (mail.state === "returned") throw new Error("Expected an incoming example");
    const { key: _, ...incoming } = mail;
    const entry = { ...incoming, sender: { kind: "person" as const, person: "studio" } };
    const selection = { ...exchange.selection, entry };
    return {
      ...inbox,
      selection,
      exchange: {
        ...exchange,
        selection,
        everything: true,
        conversation: {
          admissionTopology: exchange.conversation.admissionTopology,
          entries: [{ ...entry, direction: "incoming", sequence: 3, otherRecipients: 0 }],
        },
      },
    };
  }
  const entries = [...exchange.conversation.entries];
  const earlier = entries.find((entry) => entry.direction === "outgoing");
  const text = "Please print the cover on matte paper.";
  if (state === "sent" && earlier?.direction === "outgoing") {
    const at = instant(1798796100000),
      message = messageId("printed");
    if (!at.ok || !message.ok) throw new Error("Invalid example");
    entries.push({
      ...earlier,
      createdAt: at.value,
      sequence: 4,
      message: message.value,
      body: text,
      kind: "direct",
      reference: "urn:print:17",
    });
  }
  const reply: ReplyView = {
    state: state === "replaced" ? "refused" : state === "direct" || state === "long" ? "write" : state,
    label: "app/dispatch",
    command: "",
    id: "",
    previous: "",
    csrf: new Secret(""),
    draft: state,
    fresh: false,
    body:
      state === "write" || state === "sent"
        ? ""
        : state === "long"
          ? "The proof looks good. Please use matte paper for the cover, keep the spine as shown and deliver the finished copies to the studio before noon. Let me know when the first copy is ready."
          : text,
    reference:
      state === "reference"
        ? "incomplete"
        : state === "write" || state === "sent" || state === "long"
          ? ""
          : "urn:print:17",
    kind: state === "write" || state === "sent" || state === "long" ? "inform" : "direct",
    notice:
      state === "replaced"
        ? "A new session may hold this position. Your reply was not sent."
        : state === "reference"
          ? "Enter a valid reference or leave it blank."
          : state === "pending"
            ? "Check the result before trying again."
            : state === "retry"
              ? "No answer recorded yet. Try only this exact reply again."
              : state === "refused"
                ? "You don’t have permission to send this reply."
                : state === "sent"
                  ? "Reply sent."
                  : "",
  };
  return { ...inbox, exchange: { ...exchange, conversation: { ...exchange.conversation, entries }, reply } };
}
