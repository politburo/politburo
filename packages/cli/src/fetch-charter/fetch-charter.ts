import { unreachable } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { obtainCharter } from "../obtain-charter/obtain-charter.ts";
import { clearCharterDue, type KeptCharters } from "../state/kept-charter.ts";
import { keepStopTold } from "../state/kept-heartbeat.ts";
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

export async function fetchCharter(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const session = await openSession(io, options.value);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { home, state } = session.value;
  const obtained = await obtainCharter(io, {
    session: session.value,
    json,
    attempts: { kind: "retried" },
    otherSession: "run_again",
  });
  switch (obtained.kind) {
    case "failed": {
      const failure = obtained.failure;
      if (failure.kind === "stop") await keepStopTold(io, { home, session: state, code: failure.code, json });
      return failCall(io, { json, failure, caller: "session" });
    }
    case "obtained": {
      // Once written, the charter is no longer due. One not written is left
      // as it was: whether it is still due rests on a marker that may not
      // have been kept, so the line claims nothing of it, and names the
      // system's reason, such as `EPIPE` or `ENOSPC`. Running again fetches
      // the charter again either way.
      const written = await io.print(printed(obtained.charters, obtained.version, json));
      if (written !== "written") {
        io.stderr(
          json
            ? `${JSON.stringify({ error: { code: "output_closed", reason: written.unwritten } })}\n`
            : `politburo: the charter was fetched but could not be written to standard output (${written.unwritten}). Run fetch-charter again.\n`,
        );
        return EXIT.fault;
      }
      if (obtained.exit === EXIT.ok) await clearCharterDue(home, state);
      return obtained.exit;
    }
    case "ended":
      return obtained.exit;
    default:
      return unreachable(obtained);
  }
}

// What is printed of the charters: their text, or for a script the session, the version and the charters.
function printed(charters: KeptCharters, version: number, json: boolean): string {
  const { format: _format, ...answer } = charters;
  return json ? `${visibleJson({ ...answer, version })}\n` : textOf(charters);
}

// Each charter's text, as the server gave it, ending with a newline, and a blank line between two.
function textOf(kept: KeptCharters): string {
  return kept.charters.map((each) => (each.text.endsWith("\n") ? each.text : `${each.text}\n`)).join("\n");
}
