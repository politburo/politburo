import type {
  Conversation,
  ConversationCursor,
  ConversationEntry,
  DeliveryId,
  InboxState,
  PersonalDelivery,
} from "@politburo/core";
import type { ReplyView } from "../design-system/reply.tsx";
import type { Choice } from "./inbox-presenter.ts";

// Workers RPC preserves the roles but widens a tuple to a readonly array.
type Sent = Extract<ConversationEntry, { direction: "outgoing" }>;
export type BrowserEntry =
  | Exclude<ConversationEntry, Sent>
  | (Omit<Sent, "to"> & {
      readonly to:
        | Exclude<Sent["to"], { kind: "people" }>
        | { readonly kind: "people"; readonly roles: readonly ("admin" | "owner")[] };
    });
export type BrowserConversation = Omit<Conversation, "entries"> & { readonly entries: readonly BrowserEntry[] };
export type Exchange = {
  readonly selection: PersonalDelivery;
  readonly conversation: BrowserConversation;
  readonly history?: ConversationCursor;
  readonly everything?: true;
};

export type ConversationView = Exchange & {
  readonly receive?: Choice;
  readonly reply?: ReplyView;
  readonly done: ReadonlyMap<DeliveryId, Choice>;
  readonly notice?: string;
  readonly retries: ReadonlyMap<DeliveryId, Choice>;
};

// The selected copy stays visible even on a different history page.
// Use the conversation's newer observation when a delivery occurs in both reads.
export function displayedCopies({ selection, conversation }: Exchange): Map<DeliveryId, InboxState> {
  const copies = new Map<DeliveryId, InboxState>();
  const selected = selection.entry;
  if (selected.state !== "returned") copies.set(selected.delivery, selected.state);
  for (const entry of conversation.entries) if (entry.direction === "incoming") copies.set(entry.delivery, entry.state);
  return copies;
}
