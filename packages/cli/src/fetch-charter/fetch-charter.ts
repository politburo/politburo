import { fetchedCharterAnswer } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { CHARTER_FORMAT, type KeptCharters, writeCharters } from "../state/kept-charter.ts";
import { isFileSystemError, keepStopTold } from "../state/kept-heartbeat.ts";
import { errorCode, readState, stateFile } from "../state/state.ts";
import { visibleJson } from "../visible/visible.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const FETCH_CHARTER_OPTIONS: Options = OPTIONS;

// `politburo fetch-charter`: asks the server for the session's charter at the
// topology version its position is at now, keeps it beside the session's
// state in place of the one enrol kept, and prints it as `charter` does. The
// server records the handover, so it knows which charter the session holds.
//
// Each run sends a new command id. Losing an answer costs nothing a second
// run does not give back: the server hands the charter over again, at the
// version its position is then at.

export async function fetchCharter(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const session = await openSession(io, options.value);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { server, home, state, credential } = session.value;

  const result = await callRetrying(
    {
      server,
      operation: "fetch_charter",
      body: { commandId: io.newCommandId() },
      credential,
      answer: fetchedCharterAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok") {
    if (result.kind === "stop") await keepStopTold(io, { home, session: state, code: result.code, json });
    return failCall(io, { json, failure: result, caller: "session" });
  }

  const kept: KeptCharters = {
    format: CHARTER_FORMAT,
    server: state.server,
    workspace: state.workspace,
    position: state.position,
    generation: state.generation,
    charters: result.value.charters.map(({ topology, version, text }) => ({ topology, version, text })),
  };
  // The state may have been replaced by a later enrol while the call ran: a
  // charter kept for this session then belongs to no session, which no
  // command prints, but keeping it over the later session's would.
  const now = await readState(stateFile(home, state));
  if (!now.ok || now.value.generation !== state.generation || now.value.server !== state.server) {
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "state_replaced" } })}\n`
        : "politburo: the charter was fetched, but this session's state was replaced while the call ran, so it was not kept: run the command again as the session now kept.\n",
    );
    return EXIT.fault;
  }
  try {
    await writeCharters(home, kept);
  } catch (error) {
    // Only a refusal of the file system is a charter not kept; anything else is a bug.
    if (!isFileSystemError(error)) throw error;
    const reason = errorCode(error);
    io.stderr(
      json
        ? `${JSON.stringify({ error: { code: "charter_not_kept", reason } })}\n`
        : `politburo: the charter was fetched, but it could not be kept in ${home} (${reason}). Make the folder writable and run the command again.\n`,
    );
    return EXIT.fault;
  }
  const { format: _format, ...answer } = kept;
  io.stdout(json ? `${visibleJson({ ...answer, version: result.value.version })}\n` : textOf(kept));
  return EXIT.ok;
}

// Each charter's text, as the server gave it, ending with a newline, and a blank line between two.
function textOf(kept: KeptCharters): string {
  return kept.charters.map((each) => (each.text.endsWith("\n") ? each.text : `${each.text}\n`)).join("\n");
}
