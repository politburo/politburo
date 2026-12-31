import {
  deliveryId,
  type FetchedReturnAnswer,
  fetchedReturnAnswer,
  unreachable,
  visibleBodyCounted,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { changeShown, fetchedReturn } from "../state/kept-shown.ts";
import { escapedBodyNote } from "../visible/visible.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "./mailbox.ts";

const OPTIONS = MAIL_OPTIONS;

/** The options the command parses, which its help is made from. */
export const FETCH_RETURN_OPTIONS: Options = OPTIONS;

// `politburo fetch-return <delivery>`: fetches a message this session's
// position sent that came back to it, or with `--as-person` one the person
// sent, and prints a short header, then the body with its hidden characters
// escaped, as `read` prints one; `--json` gives the text as it was sent. A return
// says what the control plane saw of its receipt and why it came back; it
// says nothing of the work the message asked for. Fetching
// stores nothing and acks nothing, and a return needs no ack.

/**
 * What a server from before returns answers: it has no route for them, and
 * gives none, so the session is told that plainly. Every route answers the
 * same to a URL that names no Politburo workspace, so the sentence still says
 * to check it.
 */
export const FETCH_RETURN_ROUTE_UNKNOWN =
  "This server has no route for returns: check the workspace's name and, for a person, that something is applied there and that you hold a role there, since a server answers so for a workspace it does not show you. Otherwise it runs a version of Politburo from before returns, which returns no mail, so there is none to fetch from it, or POLITBURO_URL or --url does not name a Politburo server: check it.";

/**
 * Every delivery that is not a return in the caller's own mailbox is refused
 * as unknown, a delivery handed to the caller among them, which the route's
 * own sentence would call absent from a mailbox that lists it.
 */
const DELIVERY_UNKNOWN = {
  session:
    "No message that came back to this session's position has that id: check the id, which politburo inbox prints first on each line, followed by returned for a return. A delivery handed to this session is read with politburo read.",
  person:
    "No message that came back to you has that id: check the id, which politburo inbox --as-person prints first on each line, followed by returned for a return. A delivery handed to you is read with politburo read --as-person.",
} as const;

export async function fetchReturn(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const delivery = deliveryId(options.value.argument);
  // Not repeated: what was given may be a secret pasted in the wrong place.
  if (!delivery.ok) {
    return failUsage(io, {
      json,
      message: "That is not a delivery id: inbox prints them first on each line, and marks a return returned.",
    });
  }
  const mailbox = await openMailbox(io, options.value.values);
  if (!mailbox.ok) return failUsage(io, { json, message: mailbox.error.message });
  const { server, topology, credential } = mailbox.value;

  const result = await callRetrying(
    {
      server,
      operation: "fetch_return",
      body: { topology, delivery: delivery.value },
      credential,
      answer: fetchedReturnAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    return failMailCall(io, mailbox.value, {
      json,
      failure: result,
      sentences: {
        route_unknown: FETCH_RETURN_ROUTE_UNKNOWN,
        delivery_unknown: DELIVERY_UNKNOWN[mailbox.value.caller],
      },
    });
  }
  const described = json ? { text: `${visibleJson(result.value)}\n`, escaped: 0 } : describe(result.value);
  const printed = await printAnswer(io, { text: described.text, json });
  // Fetched and printed, so no listener prints it again (#523); one not printed reached nobody, and stays.
  if (printed === EXIT.ok && mailbox.value.caller === "session") {
    const { home, state } = mailbox.value.session;
    const { delivery: fetched } = result.value;
    await changeShown({ home, session: state, change: (shown) => fetchedReturn(shown, fetched) });
  }
  if (printed === EXIT.ok && described.escaped > 0) {
    const apart = described.text.endsWith("\n") ? "" : "\n";
    io.stderr(
      `${apart}${escapedBodyNote(
        mailbox.value.caller === "person" ? "fetch-return --as-person" : "fetch-return",
        described.escaped,
      )}\n`,
    );
  }
  return printed;
}

// The header, a blank line, then the body as stored, as `read` prints a
// message: the header's values and the body made visible wherever they go
// (#425), and `--json` the way to the text exactly.
function describe(returned: FetchedReturnAnswer): { readonly text: string; readonly escaped: number } {
  const namedSession = returned.reason === "session_replaced";
  const generation = namedSession ? "the session of generation" : "returned from generation";
  const header = [
    `delivery: ${returned.delivery}`,
    `message: ${returned.message}`,
    `kind: ${returned.kind}`,
    `to: position ${returned.recipient}${returned.generation === undefined ? "" : `, ${generation} ${returned.generation}`}`,
    ...(returned.reference === undefined ? [] : [`reference: ${returned.reference}`]),
    `sent: ${utc(returned.sentAt)}`,
    `returned: ${utc(returned.returnedAt)}, ${returned.reason}: ${taken(returned, namedSession)}`,
  ];
  const lines = header.map(visibleLine).join("\n");
  const body = visibleBodyCounted(returned.body);
  return { text: `${lines}\n\n${body.text}`, escaped: body.escaped };
}

// Only session_replaced proves the send named a session. A group's
// position can return mail acked by an earlier generation (#582).
function taken(returned: FetchedReturnAnswer, namedSession: boolean): string {
  if (returned.reason === "collection_expired")
    return "the deadline passed without a receipt ack. A session may have read the message";
  switch (returned.taken) {
    case true:
      return namedSession
        ? "the session it was sent to had acked receipt of this message and was not done with it"
        : "a session of the position acked receipt but processing was not acked";
    case false:
      return namedSession
        ? "the session it was sent to had not acked receipt of this message"
        : "no session of the position acked receipt";
    case undefined:
      return "no session of the recipient's position said it had this message";
    default:
      return unreachable(returned.taken);
  }
}

// ISO 8601 in UTC, as a time the server recorded; one past what a Date holds
// is printed as the milliseconds it is, as issue-code prints such an expiry.
function utc(milliseconds: number): string {
  const at = new Date(milliseconds);
  return Number.isNaN(at.getTime()) ? `${milliseconds} milliseconds after the epoch` : at.toISOString();
}
