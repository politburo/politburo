import { heartbeatAnswer } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { call } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { keepStopTold } from "../state/kept-heartbeat.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const HEARTBEAT_OPTIONS: Options = OPTIONS;

// `politburo heartbeat`: tells the control plane the enrolled session is
// alive, for a hook to send while the agent works without a model turn. It
// prints nothing when the heartbeat is heard. It is one call, never made
// again after a failure: the next tool use sends another, and a hook must
// not keep the agent waiting. A stop ends it with the stop code, so a hook
// can tell the session it was replaced. A stop is also kept beside the
// session's state, since the tool-use hook starts the heartbeat detached and
// tells the agent from what is kept, at the next tool call.

export async function heartbeat(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const session = await openSession(io, options.value);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, credential, home, state } = session.value;

  const result = await call({ server, operation: "heartbeat", body: {}, credential, answer: heartbeatAnswer });
  // Kept for the tool-use hook, which started this heartbeat detached and so never sees how it ends.
  if (result.kind === "stop") await keepStopTold(io, { home, session: state, code: result.code, json });
  if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "session" });
  return EXIT.ok;
}
