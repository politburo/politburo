import { unreachable } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { ENV } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { SESSION_OPTIONS, sessionServer, stateMessage } from "../mail/session.ts";
import { findState } from "../state/state.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const STATUS_OPTIONS: Options = OPTIONS;

// `politburo status`: says, without a call, whether this home holds a session
// for the configured server and workspace, and for which position, so a hook
// can branch on its exit code: 0 a session is kept, 1 none is kept for this
// server and workspace, 2 a usage error, which includes no server configured.
// Several positions kept and none named is a usage error, as for a session's
// other commands. It never prints a token.

/** The exit code of `status` when no session is kept for the server and workspace. */
export const STATUS_NONE_KEPT: ExitCode = EXIT.refused;

export async function status(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  const opened = await sessionServer(io, values);
  if (!opened.ok) return failUsage(io, { json, message: opened.error.message });
  const { server, home } = opened.value;
  const { base, workspace } = server;
  const named = values.position ?? io.env[ENV.position];
  const found = await findState({ home, workspace, position: named === undefined || named === "" ? undefined : named });

  if (!found.ok) {
    switch (found.error.code) {
      case "state_absent":
        io.stdout(
          json
            ? `${visibleJson({ kept: false, server: base, workspace })}\n`
            : `No session is kept here for workspace ${workspace} at ${base}: run politburo enrol with an enrolment code.\n`,
        );
        return STATUS_NONE_KEPT;
      case "state_ambiguous":
      case "state_position_invalid":
      case "state_unreadable":
        return failUsage(io, { json, message: stateMessage(found.error, server) });
      default:
        return unreachable(found.error);
    }
  }
  const state = found.value;
  if (state.server !== base) {
    // Kept for another server: none for this one, and the session's token is never sent to it.
    io.stdout(
      json
        ? `${visibleJson({ kept: false, server: base, workspace })}\n`
        : `${visibleLine(`No session is kept here for workspace ${workspace} at ${base}: position ${state.position} enrolled at ${state.server}.`)}\n`,
    );
    return STATUS_NONE_KEPT;
  }
  io.stdout(
    json
      ? `${visibleJson({
          kept: true,
          server: base,
          workspace,
          topology: state.topology,
          position: state.position,
          key: state.key,
          team: state.team,
          role: state.role,
          generation: state.generation,
        })}\n`
      : `${visibleLine(
          `Enrolled as position ${state.position} (${state.key}): role ${state.role} in team ${state.team} of topology ${state.topology}, generation ${state.generation}, at ${base} in workspace ${workspace}.`,
        )}\n`,
  );
  return EXIT.ok;
}
