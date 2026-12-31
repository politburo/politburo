import { drainEndedAnswer, parsePositionKey, positionId, visibleJson, visibleLine } from "@politburo/core";
import { type Options, parseOptions, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { failKey, isPositionKey, lookUpKeys, POSITION_KEY_MAX_LENGTH } from "../position-key/position-key.ts";
import { openOwner, topologyFrom } from "./owner.ts";

// `politburo end-drain`: an owner of a topology ends the drain of
// one of its positions, whatever its session has done, which retires the
// position (23 Dec 2026, #258). It is for a session that will not hand over,
// such as one gone for good. Mail not yet acked does not hold it back: the
// server then returns the uncollected mail, which no session acked receipt
// of, to its senders (#259), and a receipt keeps mail where it is.
//
// Each run is one call under a new command id: a run whose answer was lost
// ended the drain, and running it again is refused as `position_retired`,
// which says the drain is over.

const SESSION = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  topology: { type: "string" },
} as const;
const OPTIONS = { ...SESSION, position: { type: "string" } } as const;

/** The options the command parses, which its help is made from. */
export const END_DRAIN_OPTIONS: Options = OPTIONS;
export const END_SESSION_OPTIONS: Options = SESSION;

export async function endSession(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: SESSION, what: "a group position key or id" });
  const json = options.ok ? options.value.values.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const { values, argument } = options.value;
  const valid = isPositionKey(argument)
    ? argument.length <= POSITION_KEY_MAX_LENGTH && argument.includes(".") && parsePositionKey(argument).ok
    : positionId(argument).ok;
  if (!valid) return failUsage(io, { json, message: "Give the key or id of an active group position." });
  return end(io, { ...values, position: argument }, json, "end_session");
}

export async function endDrain(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  return end(io, options.value, json, "end_drain");
}

async function end(
  io: PrintingIo,
  values: {
    readonly url?: string;
    readonly workspace?: string;
    readonly topology?: string;
    readonly position?: string;
  },
  json: boolean,
  operation: "end_drain" | "end_session",
): Promise<ExitCode> {
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const named = values.position ?? "";
  if (isPositionKey(named) && named.length > POSITION_KEY_MAX_LENGTH) {
    return failUsage(io, {
      json,
      message: `--position takes a position key of at most ${POSITION_KEY_MAX_LENGTH} characters.`,
    });
  }
  const key = isPositionKey(named) ? named : undefined;
  const position = positionId(named);
  // Not repeated: what was given may be a secret pasted in the wrong place.
  if (key === undefined && !position.ok) {
    return failUsage(io, {
      json,
      message: `Name the position with --position <key or id>: ${io.cli} positions --as-person --topology ${visibleLine(topology.value)} prints each position's key and id.`,
    });
  }
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });
  let id: string;
  if (key === undefined) {
    id = named;
  } else {
    const looked = await lookUpKeys(io, { ...owner.value, topology: topology.value, keys: [key], caller: "person" });
    if (looked.kind === "failed") return failCall(io, { json, failure: looked.failure, caller: "person" });
    if (looked.kind === "refused") {
      // A key retired names its position no more, as the owners ruled on #374; the id still does, and a run with it returns what a cut-off end left.
      const message =
        looked.retired === undefined
          ? looked.message
          : `${looked.message} To return any of its mail a cut-off end of its drain left, run ${io.cli} end-drain --topology ${visibleLine(topology.value)} --position ${looked.retired}.`;
      return failKey(io, { json, code: looked.code, message });
    }
    const found = looked.ids.get(key);
    if (found === undefined) throw new Error("a lookup that found its keys gave no id for one");
    id = found;
  }

  const result = await callRetrying(
    {
      server: owner.value.server,
      operation,
      body: { commandId: io.newCommandId(), topology: topology.value, position: id },
      credential: owner.value.credential,
      answer: drainEndedAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
  const ended = result.value;
  if (operation === "end_session") {
    const text = `Ended the group session at position ${visibleLine(ended.position)}, retired at topology version ${ended.retiredIn}.`;
    return printAnswer(io, {
      text: json ? `${visibleJson(ended)}\n` : `${text}\n`,
      json,
      taken: {
        said: `${text} Its key no longer appears in positions.`,
        fields: { position: ended.position, retiredIn: ended.retiredIn },
      },
    });
  }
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
