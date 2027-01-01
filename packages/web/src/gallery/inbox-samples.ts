import { deliveryId, instant, messageId, type PersonalMail, positionId, Secret, topologyName } from "@politburo/core";
import { CombinedInbox } from "../inbox/combined.ts";
import type { InboxView } from "../inbox/inbox-presenter.ts";

function checked<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("Invalid inbox sample");
  return result.value;
}

const topology = checked(topologyName("orders"));
const at = checked(instant(1798795800000));
const sender = checked(positionId("dispatch"));
const example = {
  workspace: "shop",
  topology,
  delivery: checked(deliveryId("one")),
  message: checked(messageId("first")),
  sender: { kind: "position", position: sender, generation: 2 },
  recipient: { kind: "person", person: "viewer", role: "owner" },
  body: "The proof is ready. Please check the cover before we print.",
  bodyBytes: 57,
  state: "created",
  kind: "inform",
  createdAt: at,
  reference: "urn:proof-17",
  cursor: { scope: "a".repeat(64), at, sequence: 2 },
} satisfies PersonalMail;
const returned: PersonalMail = {
  workspace: "studio",
  topology,
  delivery: checked(deliveryId("two")),
  message: checked(messageId("second")),
  recipient: sender,
  sender: { kind: "person", person: "viewer" },
  kind: "direct",
  body: "Please hold the print run until tomorrow.",
  sentAt: at,
  returnedAt: at,
  taken: false,
  reason: "session_replaced",
  generation: 1,
  state: "returned",
  cursor: { scope: "b".repeat(64), at, sequence: 3 },
};

export const inboxSamples: readonly string[] = [
  "partial",
  "filled",
  "empty",
  "error",
  "selected",
  "received",
  "recovered",
  "returned",
  "unavailable",
  "uncertain",
  "filtered",
  "older",
  "long",
];
export function sampleInbox(state: string): InboxView {
  const empty = state === "empty";
  const received = state === "selected" || state === "received";
  const entry: PersonalMail = {
    ...example,
    state: received ? "receipt_acked" : "created",
    ...(state === "older"
      ? {
          delivery: checked(deliveryId("earlier")),
          body: "The first draft is ready.",
          cursor: { ...example.cursor, at: checked(instant(1798792200000)), sequence: 1 },
        }
      : {}),
    ...(state === "long" ? { body: "W".repeat(16000), workspace: "s".repeat(64) } : {}),
  };
  let inbox = new CombinedInbox([entry.workspace, "studio"]);
  if (state !== "error") {
    inbox = inbox.withAnswer(entry.workspace, {
      entries: empty ? [] : [entry],
      admissionTopology: topology,
      unread: received || empty ? 0 : ["filtered", "older"].includes(state) ? 2 : 1,
      more: state === "filtered",
    });
    if (!["partial", "filtered", "older", "long"].includes(state))
      inbox = inbox.withAnswer("studio", {
        entries: empty
          ? []
          : [
              state === "recovered"
                ? { ...returned, cursor: { ...returned.cursor, at: checked(instant(1798795860000)) } }
                : returned,
            ],
        admissionTopology: topology,
        closedAt: at,
        unread: 0,
        more: false,
      });
  }
  const selection =
    state === "selected"
      ? { admissionTopology: topology, entry }
      : state === "returned"
        ? { admissionTopology: topology, closedAt: at, entry: returned }
        : state === "unavailable" || state === "uncertain"
          ? state
          : undefined;
  return {
    person: "viewer",
    scope: {
      before: state === "older" ? new Map([["shop", example.cursor]]) : new Map(),
      ...(["filtered", "older"].includes(state) ? { workspace: "shop", topology } : {}),
    },
    page: inbox.page(),
    choices: new Map([[entry, { command: "", csrf: new Secret("") }]]),
    unconfirmed: state === "partial" ? ["studio"] : [],
    ...(selection ? { selection } : {}),
  };
}
