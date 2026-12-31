import {
  type DeliveryReturnedPayload,
  deliveryId,
  type FetchedSentAnswer,
  fetchedSentAnswer,
  type InboxState,
  type ListedSentAnswer,
  listedSentAnswer,
  messageId,
  ok,
  type Result,
  unreachable,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import { type Options, parseOptionsAndMaybeOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { type UsageError, usage } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { when } from "../time-text/time-text.ts";
import { failMailCall, MAIL_OPTIONS, type Mailbox, openMailbox } from "./mailbox.ts";

// `politburo sent [<delivery>]`: the mail this session sent and where each
// delivery stands, newest first, one page of at most 20 (#348, the owners'
// third condition). With `--not-acked` only the deliveries whose receipt no
// session acked and which did not come back, paged over what it gives, since
// what a sender mostly wants to know is what has not arrived. With a delivery
// id, that one delivery. A session's alone: a person keeps no list of its own,
// and an earlier session's sends of the same position are not this one's. It
// reads, stores nothing and acks nothing.

const OPTIONS = {
  ...MAIL_OPTIONS,
  message: { type: "string", multiple: true },
  "not-acked": { type: "boolean" },
  before: { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const SENT_OPTIONS: Options = OPTIONS;

/**
 * What a server from before #348 answers: it has no route for a sender's
 * list. Every route answers the same to a URL that names no Politburo
 * workspace, so the sentence still says to check it.
 */
export const SENT_ROUTE_UNKNOWN =
  "This server has no route for sent mail: either it runs a version of Politburo from before it, which keeps no list of what a session sent, or POLITBURO_URL or --url does not name a Politburo server: check it.";

/** A delivery the session did not send, an earlier session's of the same position among them. */
const DELIVERY_UNKNOWN =
  "This session sent no delivery with that id: check the id, which sent lists first on each line and send --json gives under deliveries; plain send prints the message's id, not a delivery's. Mail an earlier session of this position sent is not this session's to list.";

type Sent = Omit<ListedSentAnswer["sent"][number], "cursor" | "kind"> & { readonly taken?: boolean };

type Page = { readonly before?: number; readonly filter: "all" | "receipt_not_acked" };

export async function sent(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndMaybeOne({ args, options: OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;
  if (values.message !== undefined) {
    if (argument !== undefined || values.before !== undefined || values["not-acked"] || values.message.length !== 1)
      return failUsage(io, { json, message: "Give --message alone, without a delivery id, --before or --not-acked." });
    const id = messageId(values.message[0] ?? "");
    if (!id.ok) return failUsage(io, { json, message: "Give the message id printed by send." });
    const mailbox = await openMailbox(io, values);
    if (!mailbox.ok) return failUsage(io, { json, message: mailbox.error.message });
    return showMessage(io, mailbox.value, id.value, json);
  }
  if (values["as-person"]) return failUsage(io, { json, message: "--as-person requires --message with sent." });
  const asked = selection({ argument, notAcked: values["not-acked"] === true, before: values.before });
  if (!asked.ok) return failUsage(io, { json, message: asked.error.message });
  const opened = await openMailbox(io, values);
  if (!opened.ok) return failUsage(io, { json, message: opened.error.message });
  const mailbox = opened.value;
  const { server, credential, topology } = mailbox;
  const select = asked.value;
  const result = await callRetrying(
    {
      server,
      operation: "list_sent",
      body:
        select.kind === "delivery"
          ? { topology, delivery: select.delivery }
          : {
              topology,
              ...(select.page.before === undefined ? {} : { before: select.page.before }),
              filter: select.page.filter,
            },
      credential,
      answer: listedSentAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failMailCall(io, mailbox, {
      json,
      failure: result,
      sentences: { route_unknown: SENT_ROUTE_UNKNOWN, delivery_unknown: DELIVERY_UNKNOWN },
    });
  }
  const listed = result.value;
  if (json) return printAnswer(io, { text: `${visibleJson(listed)}\n`, json });
  const printed = await printAnswer(io, { text: listed.sent.map((each) => `${line(each)}\n`).join(""), json });
  if (printed === EXIT.ok && select.kind === "page") {
    // On standard error, so a script that reads the lines on standard output reads only deliveries.
    const hint = pageHint(listed, select.page);
    if (hint !== undefined) io.stderr(`${hint}\n`);
  }
  return printed;
}

async function showMessage(io: PrintingIo, mailbox: Mailbox, message: string, json: boolean): Promise<ExitCode> {
  const result = await callRetrying(
    {
      server: mailbox.server,
      credential: mailbox.credential,
      operation: "fetch_sent",
      body: { topology: mailbox.topology, message },
      answer: fetchedSentAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok")
    return failMailCall(io, mailbox, {
      json,
      failure: result,
      sentences: {
        route_unknown: "Check the server address. An older server may not support sent --message.",
        delivery_unknown:
          "No such message from this sender. Use the original sending session or person and the message id printed by send.",
      },
    });
  const view = result.value;
  if (json) return printAnswer(io, { text: `${visibleJson(view)}\n`, json });
  const lines = [visibleLine(`message ${view.message} to ${address(view.to)}`)];
  for (const entry of view.deliveries)
    lines.push(
      line({ ...entry, message: view.message, ...(view.reference === undefined ? {} : { reference: view.reference }) }),
    );
  return printAnswer(io, { text: `${lines.join("\n")}\n`, json });
}

function address(to: FetchedSentAnswer["to"]): string {
  switch (to.kind) {
    case "team":
      return `team ${to.team}`;
    case "group":
      return `group ${to.group}`;
    case "selection":
      return "selected sessions";
    case "position":
      return `position ${to.position}`;
    case "session":
      return `position ${to.position}, generation ${to.generation}`;
    case "person_role":
      return `the topology ${to.role}s`;
    case "people":
      return `the topology ${to.roles.map((role) => `${role}s`).join(" and ")}`;
    default:
      return unreachable(to);
  }
}

type Selection =
  | { readonly kind: "delivery"; readonly delivery: string }
  | { readonly kind: "page"; readonly page: Page };

function selection(given: {
  readonly argument: string | undefined;
  readonly notAcked: boolean;
  readonly before: string | undefined;
}): Result<Selection, UsageError> {
  const { argument, notAcked, before } = given;
  if (argument !== undefined) {
    if (notAcked || before !== undefined) {
      return usage("A delivery id names one delivery: give it without --not-acked or --before, which page a list.");
    }
    const delivery = deliveryId(argument);
    // Not repeated: what was given may be a secret pasted in the wrong place.
    if (!delivery.ok) {
      return usage(
        "That is not a delivery id: sent lists them first on each line, and send --json gives them under deliveries.",
      );
    }
    return ok({ kind: "delivery", delivery: delivery.value });
  }
  const filter = notAcked ? "receipt_not_acked" : "all";
  if (before === undefined) return ok({ kind: "page", page: { filter } });
  const cursor = /^[1-9][0-9]*$/.test(before) ? Number(before) : Number.NaN;
  if (!Number.isSafeInteger(cursor)) {
    return usage(
      "--before takes a cursor: the number in the hint sent gives when more follow, or a delivery's cursor in sent --json.",
    );
  }
  return ok({ kind: "page", page: { before: cursor, filter } });
}

// Delivery and message, then whom it went to and what became of it, in the
// form approved on #348: `<delivery> <message> to politburo/builders-3 ·
// receipt acked`. The cursor is for paging, so the hint and --json give it;
// the kind is in --json too. The message's reference comes last, since it may
// be long, set off by ` · ` as the state is, so a state or reason the CLI has
// no words for cannot run into it. Every value the server's, so the line is
// made visible.
function line(delivery: Sent): string {
  const taken = delivery.taken === undefined ? "" : delivery.taken ? " · receipt acked" : " · receipt not acked";
  const by = delivery.collectBy === undefined ? "" : ` · receipt due by ${when(delivery.collectBy)}`;
  const reference = delivery.reference === undefined ? "" : ` · ${delivery.reference}`;
  return visibleLine(
    `${delivery.delivery} ${delivery.message} to ${recipient(delivery)} · ${state(delivery)}${taken}${by}${reference}`,
  );
}

// A position by the key the server gave, which a person knows it by, and by
// its id only where a server from before gave none; a person role as a
// charter names people, in the plural.
function recipient({ recipient: to, state, reason }: Sent): string {
  switch (to.kind) {
    case "position": {
      const position = to.key ?? `position ${to.position}`;
      if (to.generation === undefined) return position;
      // A group's position and a named session share the same answer.
      if (state === "returned" && reason !== "session_replaced")
        return `${position}, returned from generation ${to.generation}`;
      return `${position}, the session of generation ${to.generation}`;
    }
    case "person":
      return `the topology ${to.role}s`;
    default:
      return unreachable(to);
  }
}

/**
 * What became of a delivery, in the control plane's words: what it did or was
 * told, never what became of the work. Keyed by the core's states, so the
 * compiler asks for words for a state it gains; a state or reason a later
 * server gives that this CLI does not know is printed as the server gave it.
 */
const SENT_STATES: { readonly [State in InboxState | "returned"]: string } = {
  created: "not yet handed over",
  handed_over: "handed over",
  receipt_acked: "receipt acked",
  done: "done with the message",
  returned: "returned",
};

type Returned = DeliveryReturnedPayload["recipient"];
type SentPositionReason = Extract<Returned, { kind: "position" }>["reason"];
type SentSessionReason = Exclude<Returned, { kind: "position" }>["reason"];

/** Why a numbered position's mail came back before receipt. */
const SENT_RETURN_REASONS: { readonly [Reason in SentPositionReason]: string } = {
  collection_expired: "time to collect the message ran out before receipt was acked",
  hand_over: "its position handed over with its receipt not acked",
  owner_ended: "an owner or admin of the topology ended its position's drain with its receipt not acked",
  no_session: "an apply removed its position, which no session held",
  drain_expired: "its position's drain ran out of time with its receipt not acked",
};

/**
 * A named session and a group's position both give a generation. Only
 * collection expiry guarantees receipt was never acked. For the other
 * reasons fetch-return says whether the mail was taken.
 */
const SENT_SESSION_RETURN_REASONS: { readonly [Reason in SentSessionReason]: string } = {
  collection_expired: "time to collect the message ran out before receipt was acked",
  replaced: "its position was replaced before processing was acked",
  session_replaced: "a later session took its position before the session it was sent to was done with it",
  hand_over: "its position handed over before processing was acked",
  owner_ended: "an owner or admin of the topology ended the session before processing was acked",
  drain_expired: "its position's drain ran out of time before processing was acked",
};

function state(delivery: Sent): string {
  const words = wordsFor(SENT_STATES, delivery.state);
  if (delivery.reason === undefined) return words;
  const toSession = delivery.recipient.kind === "position" && delivery.recipient.generation !== undefined;
  return `${words}: ${wordsFor(toSession ? SENT_SESSION_RETURN_REASONS : SENT_RETURN_REASONS, delivery.reason)}`;
}

// Read through `Object.hasOwn`, since the code is the server's and a plain index reaches the prototype.
function wordsFor(table: Readonly<Record<string, string>>, code: string): string {
  const words: string | undefined = Object.hasOwn(table, code) ? table[code] : undefined;
  return words ?? code;
}

// Said on standard error, as inbox says where it stopped: that more follow and
// how to list them, or that the list is empty and why that may be.
function pageHint(listed: ListedSentAnswer, page: Page): string | undefined {
  const notAcked = page.filter === "receipt_not_acked" ? " --not-acked" : "";
  if (listed.more && listed.next !== undefined) {
    return `politburo: more follow: run sent${notAcked} --before ${listed.next}, with the other options you gave, for the next page.`;
  }
  if (listed.sent.length > 0) return undefined;
  if (page.before !== undefined) {
    return page.filter === "receipt_not_acked"
      ? "politburo: nothing this session sent with its receipt not acked comes before that cursor."
      : "politburo: nothing this session sent comes before that cursor.";
  }
  return page.filter === "receipt_not_acked"
    ? "politburo: nothing this session sent waits for its receipt to be acked."
    : "politburo: no mail sent: this session has sent none.";
}
