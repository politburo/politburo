import type { DeliveryId } from "@politburo/core";
import {
  deliveryId,
  instant,
  messageId,
  type PersonalMail,
  parsePositionKey,
  positionId,
  Secret,
  topologyName,
} from "@politburo/core";
import { Inbox } from "../inbox/combined.ts";
import type { BrowserEntry } from "../inbox/conversation.ts";
import type { InboxView } from "../inbox/inbox-presenter.ts";

function checked<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("Invalid inbox sample");
  return result.value;
}

const topology = checked(topologyName("orders"));
const at = checked(instant(1798795800000));
const sender = checked(positionId("2e224a19-b915-45db-9cbf-e5f55c493c4d"));
const key = checked(parsePositionKey("app/dispatch"));
const example = {
  key,
  currentSenderListening: true,
  currentSenderRole: { name: "dispatch", index: 0 },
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
const press = {
  ...example,
  key: checked(parsePositionKey("print/press")),
  currentSenderListening: false,
  currentSenderRole: { name: "printer", index: 1 },
  sender: { kind: "position", position: checked(positionId("b914c701-03ad-401a-945d-8cdb1b3d6307")), generation: 1 },
  delivery: checked(deliveryId("run")),
  message: checked(messageId("run")),
  createdAt: checked(instant(at + 60000)),
  cursor: { ...example.cursor, sequence: 4, at: checked(instant(at + 60000)) },
  body: "The print run starts at noon.",
  bodyBytes: 29,
} satisfies PersonalMail;
const returned: PersonalMail = {
  key,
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
  "count-large",
  "count-partial",
  "partial",
  "revoked",
  "discovering",
  "reader",
  "filled",
  "done",
  "done-listening",
  "done-empty",
  "live-row",
  "live-empty",
  "empty",
  "error",
  "selected",
  "received",
  "recovered",
  "recovering",
  "returned",
  "unavailable",
  "uncertain",
  "filtered",
  "older",
  "long",
  "many",
  "many-selected",
  "thread",
  "thread-marked",
  "thread-done",
  "thread-retry",
  "thread-older",
  "wide-inbox",
  "thread-wide",
  "thread-wide-unmarked",
  "thread-wide-older",
  "thread-returned",
  "thread-long",
  "thread-missing",
];
export function sampleInbox(state: string): InboxView {
  if (state === "count-large" || state === "count-partial") {
    const partial = state === "count-partial";
    const view = sampleInbox(partial ? "partial" : "live-row");
    return {
      ...view,
      page: { ...view.page, more: true, count: { kind: partial ? "subtotal" : "known", unread: 123 } },
    };
  }
  if (state === "done" || state === "done-listening" || state === "done-empty") {
    const scope = { segment: "done" as const, before: new Map() };
    const inbox = new Inbox({ scope, settled: true, candidates: new Map([["shop", "hint"]]) });
    const entries: PersonalMail[] =
      state === "done-empty" ? [] : [{ ...press, state: "done", currentSenderListening: state === "done-listening" }];
    return {
      person: "viewer",
      owner: true,
      scope,
      page: inbox.withAnswer("shop", { entries, admissionTopology: topology, unread: 1, more: false }).page(),
      choices: new Map(),
    };
  }
  if (state === "reader") return { ...sampleInbox("empty"), owner: false };
  if (state === "revoked") {
    const { scope, person } = sampleInbox("older");
    const inbox = new Inbox({ scope, settled: true, candidates: new Map([["shop", "hint"]]) });
    return {
      scope,
      person,
      page: inbox.withAnswer("shop", undefined).page(),
      choices: new Map(),
      selection: "unavailable",
    };
  }
  if (state.startsWith("thread")) return sampleConversation(state);
  const many = state === "many" || state === "many-selected";
  const discovering = state === "discovering";
  const empty = state === "empty" || state === "live-empty" || discovering;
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
  const single = many || state.startsWith("live-") || ["filtered", "older", "long"].includes(state);
  const names = single ? [entry.workspace] : [entry.workspace, "studio"];
  if (state === "recovering") names.push("press");
  let inbox = new Inbox({
    scope: { before: new Map() },
    settled: !discovering,
    candidates: new Map(names.map((name) => [name, discovering ? "unchecked" : "hint"])),
  });
  if (state !== "error") {
    inbox = inbox.withAnswer(entry.workspace, {
      entries: empty
        ? []
        : many
          ? Array.from({ length: 40 }, (_, i) => ({
              ...entry,
              delivery: checked(deliveryId(`copy-${i}`)),
              body:
                [
                  "Check the cover before printing.\nThe proof is ready.",
                  "The binding is finished.\nPlease confirm the paper size.",
                  "Order received.\nWe can deliver on Friday.",
                ][i % 3] ?? entry.body,
              cursor: { ...entry.cursor, sequence: 40 - i, at: checked(instant(at - i * 3600000)) },
              state: i < 3 ? ("created" as const) : ("receipt_acked" as const),
            }))
          : state === "wide-inbox"
            ? [press]
            : [entry],
      admissionTopology: topology,
      unread: many ? 3 : received || empty ? 0 : ["filtered", "older"].includes(state) ? 2 : 1,
      more: state === "filtered",
    });
    if (!single && !discovering && state !== "partial")
      inbox = inbox.withAnswer("studio", {
        entries: empty
          ? []
          : [
              state === "recovered" || state === "recovering"
                ? { ...returned, cursor: { ...returned.cursor, at: checked(instant(1798795860000)) } }
                : returned,
            ],
        admissionTopology: topology,
        closedAt: at,
        unread: 0,
        more: false,
      });
  }
  const page = inbox.page();
  const active = state === "many-selected" ? page.entries[32] : undefined;
  const selection = active
    ? { admissionTopology: topology, entry: active }
    : state === "selected"
      ? { admissionTopology: topology, entry }
      : state === "returned"
        ? { admissionTopology: topology, closedAt: at, entry: returned }
        : state === "unavailable" || state === "uncertain"
          ? state
          : undefined;
  return {
    person: "viewer",
    scope: {
      ...(state === "older" ? {} : { segment: "open" as const }),
      before: state === "older" ? new Map([["shop", example.cursor]]) : new Map(),
      ...(["filtered", "older"].includes(state) ? { workspace: "shop", topology } : {}),
    },
    page,
    choices: new Map(
      page.entries
        .filter((mail) => mail.state !== "returned")
        .map((mail) => [mail, { command: "", csrf: new Secret("") }]),
    ),
    owner: true,
    ...(selection ? { selection } : {}),
  };
}

function sampleConversation(state: string): InboxView {
  const returnedPage = state === "thread-returned";
  const view = sampleInbox(returnedPage ? "returned" : "selected");
  const selected = view.selection;
  if (!selected || typeof selected === "string") throw new Error("Missing gallery selection");
  const everything = state.startsWith("thread-wide");
  const done = state === "thread-done" || (everything && state !== "thread-wide-unmarked");
  const selection =
    done && selected.entry.state !== "returned"
      ? { ...selected, entry: { ...selected.entry, state: "done" as const } }
      : selected;
  const marked = done || state === "thread-marked";
  const older = state.endsWith("-older");
  const failed = state === "thread-retry";
  const long = state === "thread-long";
  const blank = { command: "", csrf: new Secret("") };
  const first = checked(deliveryId("draft"));
  const before = { scope: "d".repeat(64), incoming: 1, outgoing: 0 };
  const earlier = checked(instant(at - 3600000));
  const recipient = { kind: "session" as const, position: sender, generation: returnedPage ? 1 : 2 };
  const history: BrowserEntry[] = [
    {
      ...example,
      direction: "incoming",
      sender: { ...example.sender, generation: 1 },
      delivery: first,
      message: checked(messageId("proof")),
      sequence: 1,
      otherRecipients: 1,
      createdAt: earlier,
      state: marked ? "receipt_acked" : "created",
      kind: "direct",
      body: long ? "W".repeat(16000) : "Please confirm the paper size.",
    },
    {
      direction: "outgoing",
      key,
      sender: { kind: "person", person: "viewer" },
      kind: "inform",
      createdAt: checked(instant(at - 1800000)),
      sequence: 2,
      topology,
      to: recipient,
      body: "Use A4 for this run.",
      message: checked(messageId("size")),
      deliveries: [
        {
          recipient,
          key,
          delivery: checked(deliveryId("answer")),
          cursor: 2,
          message: checked(messageId("size")),
          kind: "inform",
          state: "receipt_acked",
        },
      ],
    },
    { ...example, direction: "incoming", sequence: 3, otherRecipients: 0, state: done ? "done" : "receipt_acked" },
  ];
  if (everything) history.push({ ...press, direction: "incoming", sequence: 4, otherRecipients: 0 });
  const outgoing: BrowserEntry = {
    direction: "outgoing",
    key,
    sender: returned.sender,
    kind: returned.kind,
    createdAt: at,
    sequence: 3,
    topology,
    to: recipient,
    body: returned.body,
    message: returned.message,
    deliveries: [
      {
        recipient,
        key,
        delivery: returned.delivery,
        cursor: 3,
        message: returned.message,
        kind: returned.kind,
        state: "returned",
        reason: "session_replaced",
        taken: false,
        returnedGeneration: 1,
      },
    ],
  };
  const showFirst = !returnedPage && !older;
  const completed = new Map<DeliveryId, typeof blank>();
  if (showFirst && marked) completed.set(first, blank);
  if (!returnedPage && !done) completed.set(example.delivery, blank);
  return {
    ...view,
    selection,
    page: { ...view.page, count: { kind: "known", unread: (everything ? 1 : 0) + (showFirst && !marked ? 1 : 0) } },
    exchange: {
      selection,
      ...(everything ? { everything: true } : {}),
      conversation: {
        admissionTopology: topology,
        entries: returnedPage ? [outgoing] : older ? [] : history,
        ...(returnedPage ? { closedAt: at } : { older: before }),
      },
      ...(older ? { history: before } : {}),
      ...(showFirst && (!marked || everything) ? { receive: blank } : {}),
      done: completed,
      retries: failed ? new Map([[first, blank]]) : new Map(),
      ...(failed
        ? { notice: "We don't know if 1 message was marked received." }
        : state === "thread-missing"
          ? { notice: "Result unconfirmed. Check the current message states before trying again." }
          : everything
            ? {}
            : done
              ? { notice: "Marked done with the message." }
              : marked
                ? { notice: "1 message marked received." }
                : {}),
    },
  };
}
