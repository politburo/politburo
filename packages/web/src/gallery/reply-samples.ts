import { instant, messageId, Secret } from "@politburo/core";
import type { ReplyView } from "../design-system/reply.tsx";
import type { InboxView } from "../inbox/inbox-presenter.ts";
import { sampleInbox } from "./inbox-samples.ts";
export const replySamples = ["write", "long", "direct", "reference", "pending", "retry", "refused", "sent"] as const;
export function sampleReply(state: (typeof replySamples)[number]): InboxView {
  const inbox = sampleInbox("thread");
  const exchange = inbox.exchange;
  if (!exchange) throw new Error("Missing fixed conversation");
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
    state: state === "direct" || state === "long" ? "write" : state,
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
      state === "reference"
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
