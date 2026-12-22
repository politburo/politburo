import { unreachable } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { charterAgain } from "../hook/standing-instructions.ts";
import type { Io } from "../io/io.ts";
import { openSession, SESSION_OPTIONS } from "../mail/session.ts";
import { type KeptCharters, readCharters } from "../state/kept-charter.ts";
import { visibleJson } from "../visible/visible.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const CHARTER_OPTIONS: Options = OPTIONS;

// `politburo charter`: prints the charter kept for the session, by enrol or fetch-charter, without
// a call, so a session can read its charter again after a restart. The text
// is the control plane's own, generated from the applied topology, and is
// printed as it is. A session enrolled before the CLI kept charters has none,
// which is a usage error that says how to get it.

export async function charter(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const session = await openSession(io, options.value);
  if (!session.ok) return failUsage(io, { json, message: session.error.message });
  const { home, state } = session.value;

  const kept = await readCharters(home, state);
  if (!kept.ok) return failUsage(io, { json, message: notKept(kept.error.code, charterAgain(io.cli, state.position)) });
  io.stdout(json ? `${visibleJson(answerOf(kept.value))}\n` : textOf(kept.value));
  return EXIT.ok;
}

// The session and its charters, for a script: what the file holds less its format.
function answerOf(kept: KeptCharters): object {
  const { format: _format, ...rest } = kept;
  return rest;
}

// Each charter's text, as the control plane gave it, ending with a newline, and a blank line between two.
function textOf(kept: KeptCharters): string {
  return kept.charters.map((each) => (each.text.endsWith("\n") ? each.text : `${each.text}\n`)).join("\n");
}

// The commands as the agent runs them, with the position, so they act as this session in a home that holds several.
function notKept(code: "charter_absent" | "charter_unreadable" | "charter_other_session", advice: string): string {
  switch (code) {
    case "charter_absent":
      return `No charter is kept for this session, which reported in before the CLI kept one or lost the one kept: ${advice}`;
    case "charter_unreadable":
      return `The charter kept for this session cannot be read: ${advice}`;
    case "charter_other_session":
      return `The charter kept here was given to another session of this position: ${advice}`;
    default:
      return unreachable(code);
  }
}
