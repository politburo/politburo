import { ackedAnswer, deliveryId, type ProcessingOutcome } from "@politburo/core";
import { parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "./session.ts";

// `politburo ack <delivery>`: acks receipt of a delivery, saying this session
// has its message; with one of `--finished`, `--declined` or `--blocked`,
// acks processing instead, saying how the work it asked for ended. Each is
// one call to one route under a command id of its own.

const OPTIONS = {
  ...SESSION_OPTIONS,
  finished: { type: "boolean" },
  declined: { type: "boolean" },
  blocked: { type: "boolean" },
} as const;

const OUTCOMES: readonly ProcessingOutcome[] = ["finished", "declined", "blocked"];

export async function ack(io: Io, args: readonly string[]): Promise<ExitCode> {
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
  const session = await openSession(io, values);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, state, credential } = session.value;

  // Made once, so every retry of this invocation carries it and the server records one ack.
  const commandId = io.newCommandId();
  const named = { commandId, topology: state.topology, delivery: delivery.value };
  const result = await callRetrying(
    outcome === undefined
      ? { server, operation: "ack_receipt", body: named, credential, answer: ackedAnswer }
      : { server, operation: "ack_processing", body: { ...named, outcome }, credential, answer: ackedAnswer },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result });
  io.stdout(
    json
      ? `${JSON.stringify(outcome === undefined ? { delivery: delivery.value, acked: "receipt" } : { delivery: delivery.value, acked: "processing", outcome })}\n`
      : outcome === undefined
        ? `Acked receipt of ${delivery.value}.\n`
        : `Acked processing of ${delivery.value}: ${outcome}.\n`,
  );
  return EXIT.ok;
}
