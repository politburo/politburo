import { type AckProcessingRequest, ackedAnswer, deliveryId, unreachable } from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { failMailCall, MAIL_OPTIONS, openMailbox } from "./mailbox.ts";

// `politburo ack <delivery>`: acks receipt of a delivery, saying this session,
// or with `--as-person` this person, has its message; with `--done`, acks
// that it is done with the message instead, so a later session is not handed
// it when it reports in. It says nothing of the work the message asked for,
// which goes in the system of record. Each is one call to one route under a
// command id of its own.

const SHOWN = { ...MAIL_OPTIONS, done: { type: "boolean" } } as const;

// The options an older kit told sessions to give, kept so those sessions do
// not fail, and no longer named in help (#296): each acks that the session is
// done, as `--done` does, and is sent as the word it names, which a server
// from before #296 records, where `--done` is sent as `finished`. So at most
// one of the four is given: two of the old ones together were refused before
// #296 too, and `--done` beside one is refused from the start, since no
// released CLI took `--done` and a server from before #296 records only one
// word, so `--done --blocked` would have to drop one of the two.
const OPTIONS = {
  ...SHOWN,
  finished: { type: "boolean" },
  declined: { type: "boolean" },
  blocked: { type: "boolean" },
} as const;

/** The options the command's help names, which its help is made from; it also parses the three it no longer shows. */
export const ACK_OPTIONS: Options = SHOWN;

const OLD = ["finished", "declined", "blocked"] as const;
const DONE = ["done", ...OLD] as const;

/**
 * What an ack prints. A script written for a kit before #296 gives one old
 * option alone and reads `acked: "processing"` with its `outcome`, so that
 * call prints as it did; `--done` prints done.
 */
function printed(delivery: string, kind: "receipt" | "done" | (typeof OLD)[number]) {
  switch (kind) {
    case "receipt":
      return {
        fields: { delivery, acked: "receipt" },
        line: `Acked receipt of ${delivery}.`,
        said: `the receipt of ${delivery} was acked. Acking its receipt again is refused, with 1; ack it as done, with --done, once you are done with the message.`,
      };
    case "done":
      return {
        fields: { delivery, acked: "done" },
        line: `Acked ${delivery} as done.`,
        said: `${delivery} was acked as done. Acking it as done again is refused, with 1.`,
      };
    case "finished":
    case "declined":
    case "blocked":
      return {
        fields: { delivery, acked: "processing", outcome: kind },
        line: `Acked processing of ${delivery}: ${kind}.`,
        said: `the processing of ${delivery} was acked. Acking its processing again is refused, with 1.`,
      };
    default:
      return unreachable(kind);
  }
}

export async function ack(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "a delivery id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;
  const [kind = "receipt", ...others] = DONE.filter((option) => values[option] === true);
  if (others.length > 0) {
    return failUsage(io, { json, message: "Give at most one of --done, --finished, --declined and --blocked." });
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
  // A server from before #296 requires an outcome and refuses a processing ack
  // without one as request_invalid, and a CLI from main meets servers older
  // than itself. Such a server records the outcome in the session's
  // ProcessingAcked, so an old option sends its own word, the one the command
  // prints, and `--done` sends `finished`. One from #296 on records nothing of
  // it and scopes the stored command id by it, so a retry sends the same word
  // and finds its answer. It goes once no server from before #296 needs
  // reaching.
  const result = await callRetrying(
    kind === "receipt"
      ? { server, operation: "ack_receipt", body: named, credential, answer: ackedAnswer }
      : {
          server,
          operation: "ack_processing",
          // The command id is the client's own text, which the server brands as it parses.
          body: { ...named, outcome: kind === "done" ? "finished" : kind } satisfies Omit<
            AckProcessingRequest,
            "commandId"
          >,
          credential,
          answer: ackedAnswer,
        },
    io.sleep,
  );
  if (result.kind !== "ok") return failMailCall(io, mailbox.value, { json, failure: result });
  const { fields, line, said } = printed(delivery.value, kind);
  return printAnswer(io, { text: json ? `${JSON.stringify(fields)}\n` : `${line}\n`, json, taken: { said, fields } });
}
