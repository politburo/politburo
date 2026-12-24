import { deliveryId, type FetchedReturnAnswer, fetchedReturnAnswer } from "@politburo/core";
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
export const FETCH_RETURN_OPTIONS: Options = OPTIONS;

// `politburo fetch-return <delivery>`: fetches a message this session's
// position sent that came back to it, or with `--as-person` one the person
// sent, and prints a short header, then the body as it was sent. A return
// says only that no session of the recipient's position said it had the
// message; it says nothing of the work the message asked for. Fetching
// stores nothing and acks nothing, and a return needs no ack.

/**
 * What a server from before returns answers: it has no route for them, and
 * gives none, so the session is told that plainly rather than to check its
 * URL, which is what an unknown route means for any other command.
 */
export const FETCH_RETURN_ROUTE_UNKNOWN =
  "This server has no route for returns: it runs a version of Politburo from before them, and it returns no mail, so there is none to fetch from it.";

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
      sentences: { route_unknown: FETCH_RETURN_ROUTE_UNKNOWN },
    });
  }
  return printAnswer(io, {
    text: json
      ? `${visibleJson(result.value)}\n`
      : describe(result.value, io.stdoutIsTerminal ? "terminal" : "pipe_or_file"),
    json,
  });
}

// The header, a blank line, then the body exactly as stored, as `read` prints
// a message: the header's values always made visible, the body only on a
// terminal.
function describe(returned: FetchedReturnAnswer, output: "terminal" | "pipe_or_file"): string {
  const header = [
    `delivery: ${returned.delivery}`,
    `message: ${returned.message}`,
    `kind: ${returned.kind}`,
    `to: position ${returned.recipient}`,
    ...(returned.reference === undefined ? [] : [`reference: ${returned.reference}`]),
    `sent: ${utc(returned.sentAt)}`,
    `returned: ${utc(returned.returnedAt)}, ${returned.reason}: no session of the recipient's position said it had this message`,
  ];
  const lines = header.map(visibleLine).join("\n");
  return `${lines}\n\n${output === "terminal" ? visibleBody(returned.body) : returned.body}`;
}

// ISO 8601 in UTC, as a time the server recorded.
function utc(at: number): string {
  return new Date(at).toISOString();
}
