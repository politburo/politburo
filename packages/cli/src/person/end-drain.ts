import { drainEndedAnswer, positionId } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { openOwner, topologyFrom } from "./owner.ts";

// `politburo end-drain`: an owner of a topology ends the drain of
// one of its positions, whatever its session has done, which retires the
// position (23 Dec 2026, #258). It is for a session that will not hand over,
// such as one gone for good. Mail not yet acked does not hold it back, and
// today nothing is done with that mail. Once #259's returns land, only
// uncollected mail, which no session acked receipt of, goes back to its
// senders.
//
// Each run is one call under a new command id: a run whose answer was lost
// ended the drain, and running it again is refused as `position_retired`,
// which says the drain is over.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
  position: { type: "string" },
} as const;

/** The options the command parses, which its help is made from. */
export const END_DRAIN_OPTIONS: Options = OPTIONS;

export async function endDrain(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const position = positionId(values.position ?? "");
  // Not repeated: what was given may be a secret pasted in the wrong place.
  if (!position.ok) {
    return failUsage(io, {
      json,
      message: "Name the position with --position <id>: positions --as-person prints each position's id.",
    });
  }
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "end_drain",
      body: { commandId: io.newCommandId(), topology: topology.value, position: position.value },
      credential: owner.value.credential,
      answer: drainEndedAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const ended = result.value;
  // The position is the server's text, so it is shown with its control characters escaped.
  return printAnswer(io, {
    text: json
      ? `${visibleJson(ended)}\n`
      : `Ended the drain of position ${visibleLine(ended.position)}, which is retired at topology version ${ended.retiredIn}.\n`,
    json,
    taken: {
      said: `the drain of position ${visibleLine(ended.position)} was ended; it is retired at topology version ${ended.retiredIn}. Running end-drain again is refused, since the position is retired, and still returns any of its mail a cut-off end left.`,
      fields: { position: ended.position, retiredIn: ended.retiredIn },
    },
  });
}
