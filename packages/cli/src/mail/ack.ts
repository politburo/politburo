import { ackedAnswer, deliveryId, type ProcessingOutcome } from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "./mailbox.ts";

// `politburo ack <delivery>`: acks receipt of a delivery, saying this session,
// or with `--as-person` this person, has its message; with one of `--finished`, `--declined` or `--blocked`,
// acks processing instead, saying how the work it asked for ended. Each is
// one call to one route under a command id of its own.

const OPTIONS = {
  ...MAIL_OPTIONS,
  finished: { type: "boolean" },
  declined: { type: "boolean" },
  blocked: { type: "boolean" },
} as const;

/** The options the command parses, which its help is made from. */
export const ACK_OPTIONS: Options = OPTIONS;

const OUTCOMES: readonly ProcessingOutcome[] = ["finished", "declined", "blocked"];

export async function ack(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;
  const outcomes = OUTCOMES.filter((outcome) => values[outcome] === true);
  const [outcome, ...others] = outcomes;
  if (others.length > 0) {
    return failUsage(io, { json, message: "Give at most one of --finished, --declined and --blocked." });
  }
  const delivery = deliveryId(argument);
  // Not repeated: what was given may be a secret pasted in the wrong place.
  if (!delivery.ok)
    return failUsage(io, { json, message: "That is not a delivery id: inbox prints them first on each line." });
  const mailbox = await openMailbox(io, values);
  if (!mailbox.ok) return failUsage(io, { json, message: mailbox.error.message });
  const { server, topology, credential } = mailbox.value;

  // Made once, so every retry of this invocation carries it and the server records one ack.
  const commandId = io.newCommandId();
  const named = { commandId, topology, delivery: delivery.value };
  const result = await callRetrying(
    outcome === undefined
      ? { server, operation: "ack_receipt", body: named, credential, answer: ackedAnswer }
      : { server, operation: "ack_processing", body: { ...named, outcome }, credential, answer: ackedAnswer },
    io.sleep,
  );
  if (result.kind !== "ok") return failMailCall(io, mailbox.value, { json, failure: result });
  return printAnswer(io, {
    text: json
      ? `${JSON.stringify(outcome === undefined ? { delivery: delivery.value, acked: "receipt" } : { delivery: delivery.value, acked: "processing", outcome })}\n`
      : outcome === undefined
        ? `Acked receipt of ${delivery.value}.\n`
        : `Acked processing of ${delivery.value}: ${outcome}.\n`,
    json,
    taken: {
      said:
        outcome === undefined
          ? `the receipt of ${delivery.value} was acked. Acking its receipt again is refused, with 1; acking its processing with --finished, --declined or --blocked is still due and goes through.`
          : `the processing of ${delivery.value} was acked. Acking its processing again is refused, with 1.`,
      fields:
        outcome === undefined
          ? { delivery: delivery.value, acked: "receipt" }
          : { delivery: delivery.value, acked: "processing", outcome },
    },
  });
}
