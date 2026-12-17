import { deliveryId, type FetchedAnswer, fetchedAnswer, unreachable } from "@politburo/core";
import { parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "./session.ts";

// `politburo read <delivery>`: fetches the message of one delivery in the
// session's mailbox and prints a short header, then the body as the sender
// sent it. Fetching hands the delivery over; it acks nothing.

export async function read(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: SESSION_OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const delivery = deliveryId(options.value.argument);
  // Not repeated: what was given may be a secret pasted in the wrong place.
  if (!delivery.ok)
    return failUsage(io, { json, message: "That is not a delivery id: inbox prints them first on each line." });
  const session = await openSession(io, options.value.values);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, state, credential } = session.value;

  const result = await callRetrying(
    {
      server,
      operation: "fetch",
      body: { topology: state.topology, delivery: delivery.value },
      credential,
      answer: fetchedAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result });
  io.stdout(
    json ? `${jsonText(result.value)}\n` : describe(result.value, io.stdoutIsTerminal ? "terminal" : "pipe_or_file"),
  );
  return EXIT.ok;
}

// The header, a blank line, then the body exactly as stored, with nothing
// added after it: a body that ends without a newline ends the output so.
// The header's values are always made visible, so none, such as a person's
// id from the host's identity, can add a line that reads as a header's.
function describe(message: FetchedAnswer, output: "terminal" | "pipe_or_file"): string {
  const header = [
    `kind: ${message.kind}`,
    `from: ${senderOf(message.sender)}`,
    ...(message.reference === undefined ? [] : [`reference: ${message.reference}`]),
  ];
  const lines = header.map((line) => escaped(line, ANY_CONTROL)).join("\n");
  return `${lines}\n\n${output === "terminal" ? visible(message.body) : message.body}`;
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

// Control characters: C0, DEL and C1; and the same without a tab and a newline.
const ANY_CONTROL = /\p{Cc}/gu;
const CONTROL_BUT_TAB_AND_NEWLINE = /[^\P{Cc}\t\n]/gu;

/**
 * A body made safe for a terminal, which reads a control character, such as
 * the escape that begins a sequence to move the cursor or clear the screen,
 * as a command to itself: a sender could otherwise rewrite what the reader
 * sees, the header included. Each is shown as `\xHH` or `\u00HH`; a tab and a
 * newline are kept. Only a terminal is given this; a pipe or a file gets the
 * body exactly, and `--json` gives it escaped as JSON (see {@link jsonText}).
 */
function visible(body: string): string {
  return escaped(body, CONTROL_BUT_TAB_AND_NEWLINE);
}

function escaped(text: string, pattern: RegExp): string {
  return text.replace(pattern, (character) => {
    const code = character.charCodeAt(0);
    const hex = code.toString(16).padStart(2, "0");
    return code < 0x80 ? `\\x${hex}` : `\\u00${hex}`;
  });
}

// DEL and C1 controls, which JSON.stringify leaves as they are.
const LEFT_BY_JSON = /[\u007f-\u009f]/gu;

/**
 * The answer as JSON with every control character escaped: `JSON.stringify`
 * escapes C0 but leaves DEL and C1, which a terminal may read as commands
 * (U+009B begins a sequence as the escape does). The escapes are JSON's own,
 * so the text parses to the same value.
 */
function jsonText(answer: FetchedAnswer): string {
  return JSON.stringify(answer).replace(LEFT_BY_JSON, (character) => `\\u00${character.charCodeAt(0).toString(16)}`);
}
