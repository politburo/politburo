import {
  ackedAnswer,
  deliveryId,
  type FetchedAnswer,
  fetchedAnswer,
  unreachable,
  visibleBodyCounted,
  visibleJson,
  visibleLine,
} from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying, type DrainDeadline } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { alsoSent, drainDeadlineText, receiptGuidance } from "../notice/notice.ts";
import { printAnswer } from "../output/output.ts";
import type { RefusalCode } from "../refusal/refusal.ts";
import { escapedBodyNote } from "../visible/visible.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "./mailbox.ts";

const OPTIONS = { ...MAIL_OPTIONS, ack: { type: "boolean" } } as const;

/** The options the command parses, which its help is made from. */
export const READ_OPTIONS: Options = OPTIONS;

// `politburo read <delivery>`: fetches the message of one delivery in the
// session's mailbox, or with `--as-person` the person's, and prints a short header, then the body with its hidden
// characters escaped, as `visibleBody` shows them, and their count on standard
// error; `--json` gives the text as sent. Fetching hands the delivery over; it acks nothing, but with `--ack`
// it then acks receipt, once the message is printed: a message whose printing
// failed is not acked, so the next read prints it again, and one fetched while
// the position drains is not acked either (25 Dec 2026, #348).

export async function read(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const delivery = deliveryId(options.value.argument);
  // Not repeated: what was given may be a secret pasted in the wrong place.
  if (!delivery.ok)
    return failUsage(io, { json, message: "That is not a delivery id: inbox prints them first on each line." });
  const mailbox = await openMailbox(io, options.value.values);
  if (!mailbox.ok) return failUsage(io, { json, message: mailbox.error.message });
  const { server, topology, credential } = mailbox.value;

  const result = await callRetrying(
    {
      server,
      operation: "fetch",
      body: { topology, delivery: delivery.value },
      credential,
      answer: fetchedAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failMailCall(io, mailbox.value, { json, failure: result });
  const described = json ? { text: `${visibleJson(result.value)}\n`, escaped: 0 } : describe(result.value);
  const printed = await printAnswer(io, { text: described.text, json });
  if (printed !== EXIT.ok) return printed;
  // Said once, after the message, so a later line here starts on a line of its own.
  if (described.escaped > 0)
    io.stderr(
      `${parted(described.text)}${escapedBodyNote(mailbox.value.caller === "person" ? "read --as-person" : "read", described.escaped)}\n`,
    );
  // What starts standard error's next line on a line of its own, where the two streams are shown together.
  const apart = described.escaped > 0 ? "" : parted(described.text);
  if (options.value.values.ack !== true) return EXIT.ok;
  // A draining position's mail that no session acked receipt of goes back to its sender at the hand-over, so
  // receipt is acked only of mail the session will deal with, which only it can tell. A drain that begins after
  // this fetch is not seen, as a plain ack after a read does not see it (25 Dec 2026, #348).
  if (result.drainTold === true) {
    const limit = result.drainDeadline;
    io.stderr(
      json
        ? `${JSON.stringify({
            ackSent: false,
            reason: "position_draining",
            ...(limit === undefined ? {} : { drainEndsBy: limit.endsBy, drainLeft: limit.left }),
          })}\n`
        : `${apart}politburo: ${drainingNotAcked(limit)}\n`,
    );
    return EXIT.ok;
  }

  // Printed: standard output holds the message alone, so the ack says nothing
  // there, and its exit code says whether it was made.
  const acked = await callRetrying(
    {
      server,
      operation: "ack_receipt",
      body: { commandId: io.newCommandId(), topology, delivery: delivery.value },
      credential,
      answer: ackedAnswer,
    },
    io.sleep,
  );
  if (acked.kind === "refused" && acked.code === DONE_BEFORE) {
    // Nothing is left to ack, but a session that lost its context would take
    // an old directive as a new one: say it was dealt with.
    if (!json) io.stderr(`${apart}politburo: this message was already acked as done.\n`);
    return EXIT.ok;
  }
  if (acked.kind === "ok" || (acked.kind === "refused" && SETTLED.has(acked.code))) return EXIT.ok;
  // Where the two streams are shown together, a body with no newline at its
  // end would run on into this line, and the CLI's words would read as the sender's.
  if (!json) io.stderr(`${apart}politburo: the message was printed, but its receipt was not acked.\n`);
  return failMailCall(io, mailbox.value, { json, failure: acked, printed: true });
}

/** A newline to start standard error's next line on, when what was printed did not end with one. */
function parted(printed: string): string {
  return printed.endsWith("\n") ? "" : "\n";
}

// It says only what this command did: the drain is told before any ack, so a
// receipt acked before, or a delivery acked as done, is not known here, and a
// line that called the receipt not acked would be untrue of both. Mail sent
// to one session (#360) goes back when that session ends unless it is acked
// as done, even once its receipt is acked, so the line names that case from
// before any server sends such mail, as the return lines do.
// A drain with a limit says by when it ends and how long is left, in the words the listener's line uses (#362).
function drainingNotAcked(limit: DrainDeadline | undefined): string {
  const by = limit === undefined ? "" : ` ${drainDeadlineText(limit)}`;
  return `this position is being removed${by}, so read --ack acked nothing. Mail whose receipt no session has acked goes back to its sender at the hand-over${limit === undefined ? "" : ", or when that time passes"}; mail acked before does not, unless it was sent to this session alone and is not acked as done. Ack receipt with ack <delivery> only of mail this session will deal with.`;
}

const DONE_BEFORE: RefusalCode = "delivery_processing_already_acked";

// A receipt acked before, by this session or by a read --ack whose answer was
// lost, and a delivery already acked as done, leave nothing for --ack to do,
// so a read run again ends as the first did.
// Typed over the codes the CLI knows, so a code renamed on the server fails
// the build here instead of turning a settled ack into a refusal.
const SETTLED: ReadonlySet<string> = new Set<RefusalCode>(["delivery_receipt_already_acked", DONE_BEFORE]);

// The header, a blank line, then the body as stored, with nothing added after
// it: a body that ends without a newline ends the output so. The header's
// values are made visible, so none, such as a person's id from the host's
// identity, can add a line that reads as a header's, and so is the body,
// wherever it goes: an agent's output is a pipe, and a body given to it as it
// was sent would give it what the person watching cannot see (#425). `--json`
// gives the text exactly, escaped as JSON, which parses to the same text.
function describe(message: FetchedAnswer): { readonly text: string; readonly escaped: number } {
  const header = [
    `kind: ${message.kind}`,
    `from: ${senderOf(message.sender)}`,
    ...(message.to === undefined ? [] : [`to: ${addresseeOf(message.to)}`]),
    ...(message.otherRecipients === undefined ? [] : [alsoSent(message.otherRecipients)]),
    ...(message.collectBy === undefined ? [] : [receiptGuidance(message.collectBy)]),
    ...(message.reference === undefined ? [] : [`reference: ${message.reference}`]),
  ];
  const lines = header.map(visibleLine).join("\n");
  const body = visibleBodyCounted(message.body);
  return { text: `${lines}\n\n${body.text}`, escaped: body.escaped };
}

// A message sent to one session of this position (#360) goes back to its
// sender if that session ends first, receipt acked or not, so the line says
// what keeps it: being acked as done. The generation is the server's, and a
// session's own is the one status names.
function addresseeOf(to: NonNullable<FetchedAnswer["to"]>): string {
  return `the session of generation ${to.generation} alone; it goes back to its sender if that session ends before it is acked as done`;
}

function senderOf(sender: FetchedAnswer["sender"]): string {
  switch (sender.kind) {
    case "position":
      // A server from before #348, or one not asked, gives no key.
      return sender.key === undefined
        ? `position ${sender.position} (generation ${sender.generation})`
        : `${sender.key} (position ${sender.position}, generation ${sender.generation})`;
    case "person":
      return `person ${sender.person}`;
    default:
      return unreachable(sender);
  }
}
