import { ackedAnswer, deliveryId } from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "./mailbox.ts";

// `politburo ack <delivery>`: acks receipt of a delivery, saying this session,
// or with `--as-person` this person, has its message; with `--done`, acks
// that it is done with the message instead, so no later session is handed it
// again. It says nothing of the work the message asked for, which goes in the
// system of record. Each is one call to one route under a command id of its
// own.

const SHOWN = { ...MAIL_OPTIONS, done: { type: "boolean" } } as const;

// The options an older kit told sessions to give, kept so those sessions do
// not fail: each acks as `--done` does, and help no longer names them (#296).
const OPTIONS = {
  ...SHOWN,
  finished: { type: "boolean" },
  declined: { type: "boolean" },
  blocked: { type: "boolean" },
} as const;

/** The options the command's help names, which its help is made from; it also parses the three it no longer shows. */
export const ACK_OPTIONS: Options = SHOWN;

const DONE = ["done", "finished", "declined", "blocked"] as const;

export async function ack(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;
  const done = DONE.some((option) => values[option] === true);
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
    done
      ? { server, operation: "ack_processing", body: named, credential, answer: ackedAnswer }
      : { server, operation: "ack_receipt", body: named, credential, answer: ackedAnswer },
    io.sleep,
  );
  if (result.kind !== "ok") return failMailCall(io, mailbox.value, { json, failure: result });
  const fields = { delivery: delivery.value, acked: done ? "done" : "receipt" };
  return printAnswer(io, {
    text: json
      ? `${JSON.stringify(fields)}\n`
      : done
        ? `Acked ${delivery.value} as done.\n`
        : `Acked receipt of ${delivery.value}.\n`,
    json,
    taken: {
      said: done
        ? `${delivery.value} was acked as done. Acking it as done again is refused, with 1.`
        : `the receipt of ${delivery.value} was acked. Acking its receipt again is refused, with 1; acking it as done with --done is still due and goes through.`,
      fields,
    },
  });
}
