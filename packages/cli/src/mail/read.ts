import { deliveryId, type FetchedAnswer, fetchedAnswer, unreachable } from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { visibleBody, visibleJson, visibleLine } from "../visible/visible.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "./mailbox.ts";

const OPTIONS = MAIL_OPTIONS;

/** The options the command parses, which its help is made from. */
export const READ_OPTIONS: Options = OPTIONS;

// `politburo read <delivery>`: fetches the message of one delivery in the
// session's mailbox, or with `--as-person` the person's, and prints a short header, then the body as the sender
// sent it. Fetching hands the delivery over; it acks nothing.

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
  return printAnswer(io, {
    text: json
      ? `${visibleJson(result.value)}\n`
      : describe(result.value, io.stdoutIsTerminal ? "terminal" : "pipe_or_file"),
    json,
  });
}

// The header, a blank line, then the body exactly as stored, with nothing
// added after it: a body that ends without a newline ends the output so.
// The header's values are always made visible, so none, such as a person's
// id from the host's identity, can add a line that reads as a header's. The
// body is made visible only on a terminal; a pipe or a file gets it exactly,
// and `--json` gives it escaped as JSON.
function describe(message: FetchedAnswer, output: "terminal" | "pipe_or_file"): string {
  const header = [
    `kind: ${message.kind}`,
    `from: ${senderOf(message.sender)}`,
    ...(message.reference === undefined ? [] : [`reference: ${message.reference}`]),
  ];
  const lines = header.map(visibleLine).join("\n");
  return `${lines}\n\n${output === "terminal" ? visibleBody(message.body) : message.body}`;
}

function senderOf(sender: FetchedAnswer["sender"]): string {
  switch (sender.kind) {
    case "position":
      return `position ${sender.position} (generation ${sender.generation})`;
    case "person":
      return `person ${sender.person}`;
    default:
      return unreachable(sender);
  }
}
