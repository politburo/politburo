import { type Options, parseOptions } from "../arguments/arguments.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { obtainCharter } from "../obtain-charter/obtain-charter.ts";
import type { KeptCharters } from "../state/kept-charter.ts";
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
  const obtained = await obtainCharter(io, { session: session.value, json });
  if (obtained.charters !== undefined) io.stdout(printed(obtained.charters, obtained.version, json));
  return obtained.exit;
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
