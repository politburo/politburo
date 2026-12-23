import { ackedAnswer, deliveryId, unreachable } from "@politburo/core";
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

const OLD = ["finished", "declined", "blocked"] as const;

/**
 * What an ack prints. A script written for a kit before #296 gives one old
 * option alone and reads `acked: "processing"` with its `outcome`, so that
 * call prints as it did; `--done`, or old options given together, which were
 * refused before, print done.
 */
function printed(delivery: string, kind: "receipt" | "done" | (typeof OLD)[number]) {
  switch (kind) {
    case "receipt":
      return {
        fields: { delivery, acked: "receipt" },
        line: `Acked receipt of ${delivery}.`,
        said: `the receipt of ${delivery} was acked. Acking its receipt again is refused, with 1; acking it as done with --done is still due and goes through.`,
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
  const old = OLD.filter((option) => values[option] === true);
  const [onlyOld] = old;
  const kind =
    values.done !== true && old.length === 1 && onlyOld !== undefined
      ? onlyOld
      : values.done === true || old.length > 0
        ? "done"
        : "receipt";
  const done = kind !== "receipt";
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
  // ProcessingAcked, so an old option given alone sends its own word, the one
  // the command prints, and `--done` sends `finished`. One from #296 on records
  // nothing of it and scopes the stored command id by it, so a retry sends the
  // same word and finds its answer. It goes once no server from before #296
  // needs reaching.
  const processing = { ...named, outcome: kind === "done" ? "finished" : kind } as const;
  const result = await callRetrying(
    done
      ? { server, operation: "ack_processing", body: processing, credential, answer: ackedAnswer }
      : { server, operation: "ack_receipt", body: named, credential, answer: ackedAnswer },
    io.sleep,
  );
  if (result.kind !== "ok") return failMailCall(io, mailbox.value, { json, failure: result });
  const { fields, line, said } = printed(delivery.value, kind);
  return printAnswer(io, { text: json ? `${JSON.stringify(fields)}\n` : `${line}\n`, json, taken: { said, fields } });
}
