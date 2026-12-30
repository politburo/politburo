import { handedOverAnswer } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { POSITION_RETIRED } from "../hook/standing-instructions.ts";
import type { PrintingIo } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { printAnswer } from "../output/output.ts";
import { dropHandOverSent, keepHandOverSent, keepStopTold } from "../state/kept-heartbeat.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const HAND_OVER_OPTIONS: Options = OPTIONS;

// `politburo hand-over`: a session whose position drains declares that it
// has handed over, which ends the drain and retires the position (23 Dec
// 2026, #258). Mail not yet acked does not hold it back: the server then
// returns the uncollected mail, which no session acked receipt of, to its
// senders (#259); a receipt keeps mail where it is. A session reports what it
// can before it runs this.
//
// Each run sends a new command id, and that costs nothing: once the
// hand-over is stored, the session's token stops by the position's state, so
// a run whose answer was lost meets `session_position_retired` before any
// stored outcome. That stop is what a hand-over leaves, so this command
// reads it as done, and says so, with exit 0; it says too that the position
// may have retired by an owner's end of the drain instead, which the stop
// alone cannot tell apart (point 1 of the owners' ruling on #258), or by its
// limit running out before this run, a first hand-over that came late
// included (#297). `handedOver: "earlier"` says only that the position was
// retired before this run, by whichever end; the session is to stop either way.
//
// Either way the stop is kept beside the session's state, as any command
// keeps one, so the hooks tell the session to stop rather than to arm its
// listener again.

// What a session meets here cannot tell whether that end returned the mail it left: a hand-over cut off
// before its returns leaves the rest to the server's alarm (#297), and on a server without one, as the CLI
// may meet, to an owner's `end-drain`. The sentence stands alone, so the text and
// the line for an answer that could not be written both carry it; the JSON carries the fact instead, as the
// CLI's other answers do, with `uncollected: "unknown"`, never a count or a flag a script would read as mail left.
const UNCOLLECTED =
  "If whatever ended the drain, a hand-over, an owner or admin ending it or its limit running out, was cut off before it returned the uncollected mail, a server that finishes such returns itself does so within minutes, and on one that does not, that mail waits until a topology owner or admin runs `end-drain` for the position: tell your person so.";

export async function handOver(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const session = await openSession(io, options.value);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, credential, home, state } = session.value;

  // Kept before it is sent, since an answer lost on the way back keeps no stop, and the stop hook is not to tell a
  // session that ran this to arm its listener (#538).
  await keepHandOverSent(io, { home, session: state, json });
  // Made once, so every retry of this invocation carries it and the server records one hand-over.
  const body = { commandId: io.newCommandId() };
  const result = await callRetrying(
    { server, operation: "hand_over", body, credential, answer: handedOverAnswer },
    io.sleep,
  );
  if (result.kind === "stop") await keepStopTold(io, { home, session: state, code: result.code, json });
  if (result.kind === "stop" && result.code === POSITION_RETIRED) {
    const answer = { position: state.position, retired: true, handedOver: "earlier", uncollected: "unknown" };
    return printAnswer(io, {
      text: json
        ? `${JSON.stringify(answer)}\n`
        : `Position ${state.position} is already retired, by an earlier hand-over whose answer was lost, by an owner or admin ending its drain, or by its drain's limit running out. Nothing more is handed over. ${UNCOLLECTED} Stop working as it: send and ack nothing more as it, and do not arm its listener.\n`,
      json,
      taken: {
        said: `position ${state.position} is retired. ${UNCOLLECTED} Stop working as it: send and ack nothing more as it, and do not arm its listener.`,
        fields: answer,
      },
    });
  }
  if (result.kind === "refused") await dropHandOverSent(io, { home, session: state, json });
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "session" });
  // What the next call would be told: kept now, so the hooks need no call to learn the position is retired.
  await keepStopTold(io, { home, session: state, code: POSITION_RETIRED, json });
  const { retiredIn } = result.value;
  return printAnswer(io, {
    text: json
      ? `${JSON.stringify({ position: state.position, retired: true, handedOver: "now", retiredIn })}\n`
      : `Handed over position ${state.position}, which is retired at topology version ${retiredIn}. Stop working as it: send and ack nothing more as it, and do not arm its listener.\n`,
    json,
    taken: {
      said: `position ${state.position} was handed over and is retired at topology version ${retiredIn}. Stop working as it: send and ack nothing more as it, and do not arm its listener.`,
      fields: { position: state.position, retired: true, handedOver: "now", retiredIn },
    },
  });
}
