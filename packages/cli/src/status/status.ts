import { unreachable, visibleJson, visibleLine } from "@politburo/core";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { listenerHere } from "../hook/hook.ts";
import { atWorkParagraph, ownListenerLine, replacedLines, sessionCommand } from "../hook/standing-instructions.ts";
import type { Io } from "../io/io.ts";
import { joinedElsewhere, positionNamed, SESSION_OPTIONS, sessionServer, stateMessage } from "../mail/session.ts";
import {
  BINDING_CLAIM_LIFETIME_MS,
  type BindingStanding,
  bindingStanding,
  KEPT_AHEAD_TOLERANCE_MS,
} from "../state/kept-binding.ts";
import { readStop } from "../state/kept-heartbeat.ts";
import { ENVIRONMENT_POSITION_KEY, findState, namedPosition } from "../state/state.ts";

const OPTIONS = SESSION_OPTIONS;

/** The options the command parses, which its help is made from. */
export const STATUS_OPTIONS: Options = OPTIONS;

// `politburo status`: says, without a call, whether this home holds a session
// for the configured server and workspace, and for which position, so a hook
// can branch on its exit code: 0 a session is kept and told no stop, 1 none is
// kept for this server and workspace, 2 a usage error, which includes no server
// configured, and 3 a session kept that was told to stop.
// Several positions kept and none named is a usage error, as for a session's
// other commands. It never prints a token. For a session kept it also says
// whether the position is bound to a session, and for a claim no hook bound,
// the three reasons a hook may not have bound it and what to do, since a
// session that joined where no hooks run is told nothing else (22 Dec 2026,
// #227). A stop kept for the session, which a heartbeat or a session command
// learned, is told first in the words of `hook session-start`, with exit 3 as
// a session command's stop ends, and no line of where the binding stands,
// which would say to join again as if the session still held its position
// (22 Dec 2026, #233).

/** The exit code of `status` when no session is kept for the server and workspace. */
export const STATUS_NONE_KEPT: ExitCode = EXIT.refused;

export async function status(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  const opened = await sessionServer(io, values);
  if (!opened.ok) return failUsage(io, { json, message: opened.error.message });
  const { server, home, joined } = opened.value;
  const { base, workspace } = server;
  const named = namedPosition({ flag: values.position, env: io.env });
  if (!named.ok) return failUsage(io, { json, message: ENVIRONMENT_POSITION_KEY });
  const position = named.value;
  const found = await findState({ home, workspace, position });

  if (!found.ok) {
    switch (found.error.code) {
      // A key no state holds is no session kept, as an id none holds is, and ends the same way (#374).
      case "state_absent":
      case "state_key_unknown": {
        // A home that joined elsewhere is told what the session commands tell it, not to join here (#226).
        const shown = positionNamed(position);
        const elsewhere = json ? undefined : await joinedElsewhere({ home, server, joined, position: shown });
        // A key no state holds, where the workspace keeps states, names a position, so the line says so and does not send
        // the session to join again over a typo; where it keeps none, joining or enrolling is the way on, as `inbox` says.
        const none =
          found.error.code === "state_key_unknown"
            ? `No session is kept here for a position with that key in workspace ${workspace} at ${base}: name the position by its id, or report in as it first.`
            : `No session is kept here for workspace ${workspace} at ${base}: run ${io.cli} join with an invite, or ${io.cli} enrol with a code, first.`;
        io.stdout(json ? `${visibleJson({ kept: false, server: base, workspace })}\n` : `${elsewhere ?? none}\n`);
        return STATUS_NONE_KEPT;
      }
      case "state_ambiguous":
      case "state_position_invalid":
      case "state_key_ambiguous":
      case "state_unreadable":
        return failUsage(io, { json, message: stateMessage(found.error, { server, cli: io.cli }) });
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
        : `${visibleLine(`No session is kept here for workspace ${workspace} at ${base}: position ${state.position} reported in at ${state.server}.`)}\n`,
    );
    return STATUS_NONE_KEPT;
  }
  const binding = await bindingStanding(home, state, io.now());
  // A stop is kept per position, so in a home of several it is told for its own position alone.
  const stop = await readStop(home, state);
  const enrolled = visibleLine(
    `Reported in as position ${state.position} (${state.key}): role ${state.role} in team ${state.team} of topology ${state.topology}, generation ${state.generation}, at ${base} in workspace ${workspace}.`,
  );
  if (stop !== undefined) {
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
            binding,
            stop: { code: stop.code },
          })}\n`
        : `${[...replacedLines({ code: stop.code, named: state, cli: io.cli }), enrolled].join("\n")}\n`,
    );
    return EXIT.stop;
  }
  // A position no session is bound to, whose listener runs on this machine, is a session's at work: join --again,
  // without the option, and the join or enrol the binding's line names would be refused with the paragraph, a claim
  // still waiting included, so it is told first (25 Dec 2026, #380 reopened). A claim waiting or lapsed still has
  // causes a person must put right, so its line follows, naming the option where it says to run join or enrol
  // again (second review), and so does the line of a position bound to no session, which says the output must be
  // neither redirected nor cut; each names the option only where the paragraph would let the session take it (third
  // review).
  const listener = await listenerHere(io, home, state);
  const atWork = binding !== "bound" && listener !== undefined && listener.own === undefined;
  const again = sessionCommand(io.cli, "join --again", state.position);
  const taking = sessionCommand(io.cli, "join --again --take-from-session-at-work", state.position);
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
          binding,
          ...(atWork ? { atWork: true } : {}),
          ...(listener?.own === undefined ? {} : { ownListener: listener.own }),
        })}\n`
      : `${enrolled}\n${
          listener?.own !== undefined
            ? [
                ownListenerLine(io.cli, state.position, listener.own),
                bindingLine(binding, { again, rerun: "after" }),
              ].join("\n")
            : atWork
              ? [
                  atWorkParagraph(io.cli, { position: state.position, key: state.key, bound: undefined }),
                  bindingLine(binding, { again: taking, rerun: "taking" }),
                ].join("\n")
              : bindingLine(binding, { again, rerun: "plain" })
        }\n`,
  );
  return EXIT.ok;
}

/**
 * What `status` says of where the binding stands; `again` prints what join
 * printed, from the state kept, and for a session at work carries
 * `--take-from-session-at-work`. `rerun` says how a join or enrol run again is
 * named: `taking` adds the option, for a session at work, whose report-in run
 * again without it binds nothing, and runs it only where the paragraph lets
 * the session take the position. A matched listener keeps reading without a new claim,
 * so "after" defers binding recovery until it exits.
 */
function bindingLine(
  binding: BindingStanding,
  given: { readonly again: string; readonly rerun: "plain" | "taking" | "after" },
): string {
  const { again } = given;
  // The paragraph above lets a session take the position only when it is the session at work or its person says so.
  const when =
    given.rerun === "taking"
      ? "if this session is the one at work, as the paragraph above says how to tell, or your person says to take the position from the session at work, "
      : given.rerun === "after"
        ? "after this listener exits and any pending claim lapses, "
        : "";
  const sameAgain =
    given.rerun === "taking"
      ? `${when}run the same join or enrol again, adding \`--take-from-session-at-work\`, as a tool call of this session`
      : `${when}run the same join or enrol again as a tool call of this session`;
  // A hook that ran and found no claim in its call's own output binds nothing, and so do the lines init 0.1.0 and
  // 0.2.0 wrote, which read no output at all: every cause is named. Plain init below a repository's top writes at
  // the top, whose hooks a session in that folder does not run, so --here is named for every folder but the top.
  const causes = `Either the folder the session runs in has none of the kit's hooks, since a harness runs the hooks of that folder, not of the repository it works on: give it them with init --write, adding --here unless that folder is a repository's top. Without them nothing tells the session its charter or to arm its listener after a restart or a compaction: ${when}run \`${again}\` then, which prints them again. A binding claim, whether a join, an enrol or that command keeps it, binds only once a tool-use hook runs, so in such a folder none binds, and each lapses after ${BINDING_CLAIM_LIFETIME_MS / 60_000} minutes. Or its hooks are the ones init 0.1.0 or 0.2.0 wrote, which read no tool call's output and so bind no session: put today's in their place with init --replace --write, adding --here unless that folder is a repository's top. Or the claim was not in the tool call's own output, as when that output was redirected or cut, and the hook reads only that output. Whichever it was, once it is put right, ${sameAgain}, its output neither redirected nor cut: it gives the same session back and keeps a new claim.`;
  switch (binding) {
    // A binding records no time, so a claim beside it may be one the binding took and could not take away, or a
    // later one; and a hook takes a lapsed claim away. So the line never says which session asks.
    case "bound":
      return "It is bound to the session whose enrol or join the kit's tool-use hook found in that session's own tool call. A session that enrolled or joined as it later and was not bound by that hook must not act as it, and should tell its person.";
    case "claimed":
      return `It is not bound to a session yet: a binding claim waits for the kit's tool-use hook, which binds the session whose tool call printed it as that call ends. If that call has ended, the hook did not bind it. ${causes}`;
    case "claim_lapsed":
      return `It is not bound to a session: the binding claim enrol or join printed has lapsed with no hook binding it, kept more than ${BINDING_CLAIM_LIFETIME_MS / 60_000} minutes ago or more than ${KEPT_AHEAD_TOLERANCE_MS / 60_000} minute ahead of this clock. ${causes}`;
    case "unbound":
      // The next tool-use hook takes a lapsed claim away, so a join or enrol a hook did not bind ends here too.
      // A session at work was just told that this one must not act as the position, so the line does not then say that
      // every session sharing the home can (third review).
      return `${given.rerun === "taking" ? "It is bound to no session." : "It is bound to no session, so every session that shares this home can act as it."} A tool-use hook takes away a binding claim that lapsed, so this is also what a session sees whose enrol or join no hook bound: if this session's was not bound, ${sameAgain}, its output neither redirected nor cut, and run status again to see what is to happen.`;
    default:
      return unreachable(binding);
  }
}
