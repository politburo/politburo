import { randomBytes } from "node:crypto";
import path from "node:path";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { Secret } from "@politburo/core";
import type { Options } from "../arguments/arguments.ts";
import { ENV, linked, type Server, serverFrom, stateHome } from "../configuration/configuration.ts";
import { claimLine, dropClaim, readEveryReturn, redeem, type SessionAnswer, waitingLines } from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { charterText, HOOK_OUTPUT_MAX, listenerRuns } from "../hook/hook.ts";
import {
  charterAgain,
  claimedHomeLine,
  listenerCommand,
  replacedLines,
  reportInMailLine,
  sessionCommand,
  sharedHomeLine,
  standingInstructions,
} from "../hook/standing-instructions.ts";
import { INVITE_VERSION, type Invite, parseInvite } from "../invite/invite.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { joinedHomeKept, openSession } from "../mail/session.ts";
import { printAnswer } from "../output/output.ts";
import { inCommandForm } from "../refusal/refusal.ts";
import { BINDING_CLAIM_LIFETIME_MS, claimWaits, keepBindingClaim, readBinding } from "../state/kept-binding.ts";
import { readCharters } from "../state/kept-charter.ts";
import { isFileSystemError, readStop } from "../state/kept-heartbeat.ts";
import { JOINED_FORMAT, readJoined, writeJoined } from "../state/kept-join.ts";
import { errorCode, findState, type SessionState } from "../state/state.ts";
import { visibleLine } from "../visible/visible.ts";

// `politburo join <invite>`: what `enrol` and `hook session-start` do
// together, for a session that has nothing of Politburo but one pasted
// line. It reports in with the invite's code, keeps the session's state and
// where it joined, and prints what the agent needs to take part: where it
// joined, as who, the listener to arm, the standing instructions, the
// charter, and how to print all of it again, since a session that joined
// without the kit's hooks is told nothing on its own after a compaction or a
// restart. `join --again` is that reprint, from what was kept, without a
// call. Nothing it prints holds the invite or any part of it, nor a token.
// Every command it prints names the session's position, since several
// sessions of one workspace can be kept in one home, and a command that names
// none would then not know which to act as.

// A long name on purpose, so nobody gives it by habit: it takes a position
// from a session whose listener runs on this machine (25 Dec 2026, #380).
const TAKE = "take-from-session-at-work";

const OPTIONS = {
  again: { type: "boolean" },
  position: { type: "string" },
  [TAKE]: { type: "boolean" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

/** The options the command parses, which its help is made from. */
export const JOIN_OPTIONS: Options = OPTIONS;

const GIVE_ONE =
  "Give the invite on standard input: politburo join - <<'INVITE', then the invite on a line of its own and INVITE on the next, so it is in no command line; an invite given as the one argument, as earlier prompts did, is still read. With --again, give none, and --position to name the position whose session to print.";

export async function join(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  // Prompts printed before #335 give the invite as an argument, so join still
  // takes one, and says where npm may have kept it when npm may have started
  // the CLI. It is told before any usage error, since an invite that was not
  // redeemed is the one most worth removing from the log.
  const kept = args.some(carriesInvite) ? argumentKept(io.env) : undefined;
  if (kept !== undefined) io.stderr(`${kept}\n`);
  const parsed = parseJoin(args);
  if (parsed.kind === "usage") return failUsage(io, { json: false, message: inCommandForm(parsed.message, io.cli) });
  if (parsed.kind === "again") return printAgain(io, parsed);

  // The argument, or standard input for `-`: a person who runs join by hand can keep it out of the shell's history.
  const text = parsed.invite === "-" ? (utf8Text(await io.stdin()) ?? "") : parsed.invite;
  const invite = parseInvite(new Secret(text));
  if (!invite.ok) return failUsage(io, { json: false, message: invite.error.message });
  const disagreeing = disagreement(io, invite.value);
  if (disagreeing !== undefined) return failUsage(io, { json: false, message: disagreeing });
  const occupied = await joinedElsewhere(io, invite.value.server);
  if (occupied !== undefined) return failUsage(io, { json: false, message: occupied });
  const held = await findState({
    home: stateHome({ env: io.env, home: io.home }),
    workspace: invite.value.server.workspace,
    position: undefined,
  });

  const redeemed = await redeem(io, {
    // The invite names the server; the environment, the session's own link, which report-in carries.
    server: { ...invite.value.server, ...linked(io.env) },
    code: invite.value.code,
    json: false,
    topology: invite.value.topology,
    again: "join",
  });
  if (redeemed.kind === "ended") return redeemed.exit;
  const { state, home } = redeemed;
  try {
    await writeJoined(home, {
      format: JOINED_FORMAT,
      server: state.server,
      workspace: state.workspace,
      topology: state.topology,
    });
  } catch (error) {
    io.stderr(
      `politburo: the session reported in, but where it joined could not be kept in ${home} (${errorCode(error)}). Make the folder writable and run join again with the same invite: it gives the same session back.\n`,
    );
    // Its line is not printed, so nothing could bind with it; kept, it would start the CLI on every tool call until it lapsed.
    // Already ending with a fault: a claim that cannot be taken away lapses on its own.
    // A claim this run did not keep is not its own to take away, whoever kept it.
    if (redeemed.claim !== undefined) await dropClaim(home, state, redeemed.claim);
    return EXIT.fault;
  }
  // Read once where it joined is kept, so a session cut off in the read can still tell which server it is with.
  const read = await readEveryReturn(io, { enrolled: redeemed, json: false });
  if (read.kind === "ended") return read.exit;
  const { answer } = read;
  // One print, so a closed output is told once, with what the server took.
  let output =
    redeemed.claim === undefined ? "" : `${claimLine(redeemed.claim, { cli: io.cli, position: state.position })}\n`;
  if (redeemed.earlier) output += `${EARLIER}\n`;
  // Said once, as join writes into a home that already held this session (its
  // server and position) and still holds it alone; a home of several
  // positions, or a session that names its own, is not shared this way
  // (22 Dec 2026, #163). Nor is one bound to a session: a binding kept for this
  // generation is a session's already. A claim kept binds the session that ran
  // join, as the call ends, only where the kit's hooks run, which join cannot
  // tell, so it is told both. A session told it was replaced is told nothing
  // of the home, as a session start is not (22 Dec 2026, #192).
  const homeLine =
    held.ok &&
    held.value.server === state.server &&
    held.value.position === state.position &&
    !named(io) &&
    (await readBinding(home, state)) === undefined &&
    (await readStop(home, state)) === undefined
      ? redeemed.claim === undefined
        ? sharedHomeLine(state.position)
        : claimedHomeLine(io.cli, state.position)
      : undefined;
  if (homeLine !== undefined) output += `Politburo: ${homeLine}\n`;
  if (redeemed.earlier || homeLine !== undefined) output += "\n";
  output += await joinedText(io.cli, {
    server: invite.value.server,
    home,
    state,
    opening: { kind: "joined", mail: answer.mail },
  });
  const printed = await printAnswer(io, {
    text: output,
    json: false,
    taken: {
      said: `the session reported in as position ${state.position}, and its state was kept: run ${io.cli} join again with the same invite to print what it says, which gives this session back with a new binding claim.`,
      fields: { position: state.position },
    },
  });
  // The claim's line went with the lost answer, so nothing can bind with it.
  if (printed !== EXIT.ok && redeemed.claim !== undefined) await dropClaim(home, state, redeemed.claim);
  return printed;
}

/**
 * What a session is told when its invite came as an argument and npm started
 * the CLI: npm writes the command line into its debug log as `verbose argv`,
 * so `npx … join <invite>` leaves the invite in a file (24 Dec 2026, #335).
 * npm sets `npm_command` for every process below it, so it says npm is
 * somewhere above this one, not that npm was given this command line: under
 * `npm run`, a script that ran join is told too, which costs a line too many
 * and nothing more. A process with no npm above it is told nothing. npm passes
 * on its cache and any logs folder set apart from it, the logs folder in the
 * case it was set in (`NPM_CONFIG_LOGS_DIR` stays upper case), so the
 * settings are read in lower case first, which is how npm sets them for the
 * run, then in any case, and npm's default named otherwise.
 */
function argumentKept(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const given = (value: string | undefined): string | undefined => (value === "" ? undefined : value);
  // The lower-case name first: it is the one npm sets for this run, as
  // `--logs-dir` does over an exported upper-case one. Any case only after.
  const set = (name: string): string | undefined =>
    given(env[name]) ??
    Object.entries(env).find(([key, value]) => key.toLowerCase() === name && given(value) !== undefined)?.[1];
  if (set("npm_command") === undefined) return undefined;
  const logs = set("npm_config_logs_dir");
  const cache = set("npm_config_cache");
  const where =
    logs !== undefined
      ? visibleLine(logs)
      : cache !== undefined
        ? visibleLine(path.join(cache, "_logs"))
        : "the npm cache's _logs folder (~/.npm/_logs by default)";
  return [
    `politburo: the invite was given as an argument, and npm may have kept the command line, invite and all, in its debug log under ${where}; a shell may have kept it in its history too.`,
    "Remove the log that holds it, whether or not this session joins.",
    "Next time give the invite on standard input, as the prompt now does: join - <<'INVITE', then the invite on a line of its own, then INVITE.",
  ].join(" ");
}

/** Whether an argument holds an invite: its version's prefix and a dot, on its own or after an option's `=`. */
function carriesInvite(argument: string): boolean {
  return argument.includes(`${INVITE_VERSION}.`);
}

// The home keeps one command id per invite, so a second session joining by
// one invite to a role from the same home is given the first one's session,
// and the CLI cannot tell it from the first session running join again.
const EARLIER = [
  "Politburo: this home has joined with this invite before, so join gave back the session it took then, not a new one.",
  "That is what running join again is for. But if another session joined by this invite from this home, both are now one session.",
].join("\n");

function named(io: PrintingIo): boolean {
  const position = io.env[ENV.position];
  return position !== undefined && position !== "";
}

type Parsed =
  | { readonly kind: "join"; readonly invite: string }
  | { readonly kind: "again"; readonly position?: string; readonly take: boolean }
  | { readonly kind: "usage"; readonly message: string };

// The invite is the one positional argument, or `--again` alone, with the
// position whose session to print if it is named. An invite names its own
// position, so `--position` goes with `--again` only. A usage error repeats
// nothing given, which may be the invite pasted in a wrong place.
function parseJoin(args: readonly string[]): Parsed {
  let values: { readonly again?: boolean; readonly position?: string; readonly [TAKE]?: boolean };
  let positionals: readonly string[];
  try {
    ({ values, positionals } = parseArgs({ args: [...args], options: OPTIONS, strict: true, allowPositionals: true }));
  } catch {
    return { kind: "usage", message: `An unknown option, or one with a value it does not take. ${GIVE_ONE}` };
  }
  const [invite, ...more] = positionals;
  if (values.again === true) {
    if (invite !== undefined) return { kind: "usage", message: GIVE_ONE };
    const take = values[TAKE] === true;
    return values.position === undefined ? { kind: "again", take } : { kind: "again", position: values.position, take };
  }
  if (values[TAKE] !== undefined) {
    return {
      kind: "usage",
      message: `--${TAKE} goes only with --again, which takes a position back from what this home keeps. ${GIVE_ONE}`,
    };
  }
  if (values.position !== undefined) return { kind: "usage", message: GIVE_ONE };
  return invite === undefined || more.length > 0 ? { kind: "usage", message: GIVE_ONE } : { kind: "join", invite };
}

/**
 * A setting that names another server, workspace or topology than the
 * invite. Taking either would be wrong: the environment would send the
 * code where the invite did not say, and the invite would pass over what a
 * person set on purpose. The invite's values are not repeated.
 */
function disagreement(io: PrintingIo, invite: Invite): string | undefined {
  const set = (name: string): string | undefined => {
    const value = io.env[name];
    return value === undefined || value === "" ? undefined : value;
  };
  const url = set(ENV.url);
  // The setting as the configuration reads it, so a trailing slash is no difference.
  if (url !== undefined) {
    const named = serverFrom({ env: {}, url, workspace: invite.server.workspace });
    if (!named.ok || named.value.base !== invite.server.base) return differs(ENV.url, "server");
  }
  if (set(ENV.workspace) !== undefined && set(ENV.workspace) !== invite.server.workspace) {
    return differs(ENV.workspace, "workspace");
  }
  if (set(ENV.topology) !== undefined && set(ENV.topology) !== invite.topology)
    return differs(ENV.topology, "topology");
  return undefined;
}

function differs(name: string, what: string): string {
  return `${name} names another ${what} than the invite does. Unset it to join with this invite, or ask for an invite to the ${what} it names.`;
}

/**
 * `join --again`: what join printed, from the state kept, for after a
 * compaction, a restart or a cleared context. It keeps a binding claim, as
 * join does, so the tool-use hook after it binds the position to the session
 * that ran it, with no call to the server and no new generation: a session
 * whose person cleared its context, or started another in the same folder,
 * takes its position back without a new invite (25 Dec 2026, #380). It takes
 * nothing from a session at work: a binding whose listener runs on this
 * machine is left as it is, unless the long option says to take it, whether
 * the position is bound or not. A bound session may be this one after a
 * compaction, and is told it has nothing to do; with none bound, the listener
 * may be this session's own, after its binding claim lapsed before a hook took
 * it, which the CLI cannot tell from another's, so it is told the option binds
 * the position to it. A stop kept for the state still
 * wins, and nothing is claimed; so does a claim that still waits for its hook,
 * which is left as it is. Each case that binds nothing ends with 0, as a bind
 * does: nothing failed, and its text says what to do. Two runs for one
 * position at the same moment can both find no claim waiting, and the later
 * claim is the one kept, so the earlier's hook binds nothing, which its claim
 * line and `status` say; the look narrows the window and is no lock.
 */
async function printAgain(
  io: PrintingIo,
  given: { readonly position?: string | undefined; readonly take: boolean },
): Promise<ExitCode> {
  const session = await openSession(io, { position: given.position });
  if (!session.ok) return failUsage(io, { json: false, message: session.error.message });
  const { server, home, state } = session.value;
  const text = await joinedText(io.cli, { server, home, state, opening: { kind: "again" } });
  if ((await readStop(home, state)) !== undefined) return printAnswer(io, { text, json: false });
  if (!given.take && (await listenerRuns(io, home, state))) {
    const bound = await readBinding(home, state);
    const command = sessionCommand(io.cli, `join --again --${TAKE}`, state.position);
    // The CLI knows only that a listener runs and that no binding is kept, not whose the listener is: a kit session
    // whose claim lapsed before a tool-use hook took it is unbound with its own listener running.
    const advice =
      bound === undefined
        ? `position ${state.position} is bound to no session, though a listener for it runs on this machine, so this binds nothing. If that listener is this session's own, as it is for a session whose binding claim lapsed before a hook took it, run \`${command}\`, which binds the position to this session. If it is another session's, leave the position to it; only if your person says to take it from that session, run the same command.`
        : `position ${state.position} is bound to session ${visibleLine(bound)}, whose listener runs on this machine, so this binds nothing. If that is this session, after a compaction, it holds the position already and has nothing to do. If it is another session at work, leave the position to it; only if your person says to take it from that session, run \`${command}\`.`;
    return printAnswer(io, { text: `Politburo: ${advice}\n\n${text}`, json: false });
  }
  // A claim that waits is another run's, a join's or enrol's that is binding its session or one of this command's
  // own whose output was cut: replacing it would leave that call's hook nothing to bind with.
  if (await claimWaits(home, state, io.now())) {
    return printAnswer(io, {
      text: `Politburo: a binding claim for position ${state.position} waits for the tool call that printed it, made by a join, an enrol or this command less than ${BINDING_CLAIM_LIFETIME_MS / 60_000} minutes ago, so this binds nothing. Once that call has ended, run \`${sessionCommand(io.cli, "status", state.position)}\` to see whether it bound; if it did not, run this again after the claim has lapsed.\n\n${text}`,
      json: false,
    });
  }
  let claim: string | undefined;
  try {
    claim = await keepBindingClaim({ home, session: state, claim: randomBytes(16).toString("hex"), now: io.now() });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      `politburo: the claim that binds this position to this session could not be kept (${errorCode(error)}), so this session is not bound to it: a binding kept before is left as it was.\n`,
    );
  }
  const printed = await printAnswer(io, {
    text: claim === undefined ? text : `${claimLine(claim, { cli: io.cli, position: state.position })}\n${text}`,
    json: false,
  });
  // The claim's line went with the lost answer, so nothing can bind with it.
  if (printed !== EXIT.ok && claim !== undefined) await dropClaim(home, state, claim);
  return printed;
}

/**
 * What join prints, in order: the server's origin, the position with its
 * team and role, the listener to arm, the standing instructions, the mail
 * waiting at report-in, the charter or the line to read it, and the command
 * that prints it again.
 */
async function joinedText(
  cli: string,
  given: {
    readonly server: Server;
    readonly home: string;
    readonly state: SessionState;
    readonly opening: Opening;
  },
): Promise<string> {
  const { server, home, state, opening } = given;
  const origin = new URL(server.base).origin;
  const command = (text: string): string => sessionCommand(cli, text, state.position);
  const again = `After a compaction or a restart, run \`${command("join --again")}\` to print all of this again.\n`;
  const stop = await readStop(home, state);
  if (stop !== undefined) {
    return [...replacedLines(stop.code, state.position), ""].join("\n");
  }
  const before = [
    visibleLine(
      opening.kind === "joined"
        ? `Politburo: joined workspace ${server.workspace} at ${origin}.`
        : `Politburo: this session joined workspace ${server.workspace} at ${origin}.`,
    ),
    visibleLine(
      `It is position ${state.position} (${state.key}): role ${state.role} in team ${state.team} of topology ${state.topology}, generation ${state.generation}.`,
    ),
    `Now arm the listener: run \`${listenerCommand(cli, state.position)}\` under the Monitor tool.`,
    "",
    // The mail comes after the standing instructions: up to a page of notices
    // could otherwise push them past what an agent's tool shows.
    standingInstructions(cli, state.position),
    ...mailLines(command, state, opening),
    "",
  ].join("\n");
  const charters = await readCharters(home, state);
  if (!charters.ok) {
    // A join that cannot keep the charter ends before this, so this is
    // reached printing again, where the session may have enrolled: status
    // names join --again to every session it finds kept.
    return `${before}The charter kept for this session cannot be printed (${charters.error.code}): ${charterAgain(cli, state.position)}\n${again}`;
  }
  const whole = `${before}Its role charter, as the control plane generated it:\n\n${charterText(charters.value)}${again}`;
  // Past the bound an agent's tool may show only part of it, which would cut the charter short.
  return whole.length <= HOOK_OUTPUT_MAX
    ? whole
    : `${before}Its role charter is too long to print here: read it whole with \`${command("charter")}\`.\n${again}`;
}

// The mail report-in handed over is past the cursor kept, so neither the
// listener nor inbox prints it: join names each delivery, and says how to list
// them again. Printed again later, join has only the state, which keeps no mail.
function mailLines(command: (text: string) => string, state: SessionState, opening: Opening): readonly string[] {
  if (opening.kind === "again") return [reportInMailLine(command)];
  // The returns' own lines, from waitingLines, already say to read them with fetch-return.
  const returned = (opening.mail.returns ?? []).length > 0;
  const delivered = opening.mail.notices.length > 0;
  if (!delivered && !returned) return ["No mail was waiting when this session joined."];
  return [
    ...waitingLines(opening.mail, state.cursor),
    ...(delivered
      ? [
          `Read and ack receipt of each of those deliveries with \`${command("read <delivery> --ack")}\`, as the standing instructions say; \`${command("inbox --all")}\` lists them again, among every delivery from the start.`,
        ]
      : []),
  ];
}

/** How a join, or the session-start hook, tells a session of mail report-in handed over, once only the state is kept. */
type Opening = { readonly kind: "joined"; readonly mail: SessionAnswer["mail"] } | { readonly kind: "again" };

// One home keeps where one session joined, and a command with nothing set
// reads it to find its session. A second session joining another server or
// workspace from the same home would redirect the first one's commands to
// its own state, so it is refused before the code is spent, while the first
// session's state is kept. Several sessions joined to one workspace are
// already told apart: each command join prints names its position.
async function joinedElsewhere(io: PrintingIo, server: Server): Promise<string | undefined> {
  const home = stateHome({ env: io.env, home: io.home });
  const joined = await readJoined(home);
  if (!joined.ok) return undefined;
  if (joined.value.server === server.base && joined.value.workspace === server.workspace) return undefined;
  // The same words as the advice a session command gives such a home, so the two never disagree (#240).
  return (await joinedHomeKept({ home, joined: joined.value }))?.line;
}
