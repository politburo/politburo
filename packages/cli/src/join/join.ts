import { randomBytes } from "node:crypto";
import path from "node:path";
import { type ParseArgsConfig, parseArgs } from "node:util";
import {
  HARNESS_ID_MAX_LENGTH,
  heartbeatAnswer,
  isHarnessId,
  Secret,
  topologyName,
  unreachable,
  visibleLine,
} from "@politburo/core";
import type { Options } from "../arguments/arguments.ts";
import { call } from "../client/client.ts";
import { ENV, linked, type Server, serverFrom, stateHome } from "../configuration/configuration.ts";
import {
  claimLine,
  dropClaim,
  type Redeemed,
  readEveryReturn,
  redeem,
  type SessionAnswer,
  waitingLines,
} from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import { HOOK_OUTPUT_MAX, listenerHere } from "../hook/hook.ts";
import {
  atWorkParagraph,
  charterAgain,
  claimedHomeLine,
  listenerCommand,
  ownListenerLine,
  positionName,
  replacedLines,
  reportInMailLine,
  sessionCommand,
  sharedHomeLine,
  standingInstructions,
  WORKSPACE_CLOSED,
} from "../hook/standing-instructions.ts";
import { INVITE_VERSION, type Invite, parseInvite } from "../invite/invite.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";
import { joinedHomeKept, openSession, type Session } from "../mail/session.ts";
import { printAnswer } from "../output/output.ts";
import { inCommandForm } from "../refusal/refusal.ts";
import {
  HARNESS_ID_VARIABLES,
  type HarnessIdVariable,
  harnessFrom,
  missingSettings,
  STANDING_ALREADY_JOINED,
  STANDING_INVITE,
  STANDING_SENTENCES,
  standingInviteFrom,
} from "../standing/standing.ts";
import { BINDING_CLAIM_LIFETIME_MS, claimWaits, keepBindingClaim, readBinding } from "../state/kept-binding.ts";
import { charterText, readCharters } from "../state/kept-charter.ts";
import { dropStop, isFileSystemError, keepStopTold, readStop, stopFile } from "../state/kept-heartbeat.ts";
import { JOINED_FORMAT, readJoined, writeJoined } from "../state/kept-join.ts";
import {
  keepingFix,
  keepStandingSession,
  keptByHarness,
  keptInCommand,
  type StandingKeeping,
} from "../state/kept-standing.ts";
import { errorCode, findState, type SessionState } from "../state/state.ts";

// `politburo join <invite>`: what `enrol` and `hook session-start` do
// together, for a session that has nothing of Politburo but one pasted
// line. It reports in with the invite's code, keeps the session's state and
// where it joined, and prints what the agent needs to take part: where it
// joined, as who, the listener to arm, the standing instructions, the
// charter, and how to print all of it again, since a session that joined
// without the kit's hooks is told nothing on its own after a compaction or a
// restart. `join --again` is that reprint, from what was kept, without a
// call but where this home kept the stop of a closed workspace, when it asks
// the server once whether the workspace is open again (#455). Nothing it prints holds the invite or any part of it, nor a token.
// Every command it prints names the session's position, since several
// sessions of one workspace can be kept in one home, and a command that names
// none would then not know which to act as.

// A long name on purpose, so nobody gives it by habit: it takes a position
// from a session whose listener runs on this machine (25 Dec 2026, #380).
const TAKE = "take-from-session-at-work";

const OPTIONS = {
  again: { type: "boolean" },
  position: { type: "string" },
  standing: { type: "boolean" },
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
  if (parsed.kind === "standing") return await joinStanding(io, parsed);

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
    credential: { code: invite.value.code },
    json: false,
    topology: invite.value.topology,
    again: "join",
    take: parsed.take,
    // Kept before the run can end at the paragraph, so a session that joined and is at work elsewhere still has its
    // record, which its later commands read to tell which server it is with (second review).
    keepBeside: async ({ state, home }) => {
      try {
        await writeJoined(home, {
          format: JOINED_FORMAT,
          server: state.server,
          workspace: state.workspace,
          topology: state.topology,
        });
        return true;
      } catch (error) {
        io.stderr(
          `politburo: the session reported in, but where it joined could not be kept in ${home} (${errorCode(error)}). Make the folder writable and run join again with the same invite: it gives the same session back.\n`,
        );
        return false;
      }
    },
  });
  return await printJoined(io, { redeemed, held, server: invite.value.server, by: "invite", rerun: "given_back" });
}

// Where a standing join reads all it needs, which a usage error names.
const STANDING_GIVEN = `join --standing reads the invite from ${STANDING_INVITE}, and the server, the workspace and the topology from ${ENV.url}, ${ENV.workspace} and ${ENV.topology}, which an environment's settings give.`;

/**
 * `join --standing`: a join by the standing invite an environment's settings
 * give, read into a `Secret` and sent in report-in's credential field alone
 * (#491). The harness's id, when there is one, keys the command id and the
 * session this home keeps for it, which the join sends, so the server can say
 * the session is this conversation's own and bind nothing, and the run then
 * prints that session as `join --again` does.
 */
async function joinStanding(io: PrintingIo, given: { readonly take: boolean }): Promise<ExitCode> {
  const invite = standingInviteFrom(io.env);
  const missing = [...(invite === undefined ? [STANDING_INVITE] : []), ...missingSettings(io.env)];
  if (invite === undefined || missing.length > 0) {
    return failUsage(io, { json: false, message: `Not set: ${missing.join(", ")}. ${STANDING_GIVEN}` });
  }
  const server = serverFrom({ env: io.env, url: undefined, workspace: undefined });
  if (!server.ok) return failUsage(io, { json: false, message: server.error.message });
  const topology = topologyName(io.env[ENV.topology] ?? "");
  if (!topology.ok) return failUsage(io, { json: false, message: `${ENV.topology} is not a topology's name.` });
  // Checked before any call: the server refuses such an id on every run, and its refusal names a path, not the
  // variable a person or a harness can change (issue #521).
  const harness = harnessFrom(io.env);
  if (harness !== undefined && !isHarnessId(harness.id)) {
    return failUsage(io, {
      json: false,
      message: `${harness.variable} holds no harness id a standing join can send: one is 1 to ${HARNESS_ID_MAX_LENGTH} printable ASCII characters, with no space. ${unsetting(harness.variable)}; an id set by hand must be new in each conversation.`,
    });
  }
  const occupied = await joinedElsewhere(io, server.value);
  if (occupied !== undefined) return failUsage(io, { json: false, message: occupied });
  const home = stateHome({ env: io.env, home: io.home });
  const claiming = { now: io.now, sleep: io.sleep };
  const keyed =
    harness === undefined ? undefined : { server: server.value, topology: topology.value, harness, claiming };
  let keeping: StandingKeeping;
  try {
    keeping =
      keyed === undefined
        ? keptInCommand(invite)
        : await keptByHarness(home, {
            ...keyed,
            invite,
            // A session whose state is gone, or of another server, is not sent: the server would say it is this
            // join's own, and printAgain would have no state to go on with (second review).
            opens: async (own) => {
              const found = await findState({ home, workspace: server.value.workspace, position: own.position });
              return found.ok && found.value.server === server.value.base;
            },
          });
  } catch (error) {
    io.stderr(
      `politburo: what this home keeps of its standing joins could not be read in ${home} (${errorCode(error)}), so nothing was sent. Make the folder readable and run \`${io.cli} join --standing\` again.\n`,
    );
    return EXIT.fault;
  }
  // Only a harness id keeps the command id past this run, so only then does a run again give the same session back.
  // Without one, a run again is a new join, which takes another seat, so the line names the state already kept, which
  // prints the session; the commands it then runs need no joined.json, as the variables a standing join needs name
  // the server and the workspace. A run that took the seat from a session at work says so again, since that
  // session's listener may still run for the state, and without the option the print would be refused (issue #516).
  // With a harness id the run again is the join itself, which takes the seat from that session again (second review).
  const taking = given.take ? ` --${TAKE}` : "";
  const goOnWith = (position: string): string =>
    keyed === undefined
      ? `run \`${sessionCommand(io.cli, "join --again", position)}${taking}\`, which prints the session it joined`
      : `run \`${io.cli} join --standing${taking}\` again: it gives the same session back`;
  const held = await findState({ home, workspace: server.value.workspace, position: undefined });
  const redeemed = await redeem(io, {
    server: server.value,
    credential: { keeping },
    json: false,
    // No topology is given: the server joins a standing invite in its own
    // (#490), so the answer's is taken, as refusing it would leave the seat
    // bound to no one.
    again: "join",
    rerun: {
      words: `run \`${io.cli} join --standing${taking}\` again`,
      session: keyed === undefined ? "not_promised" : "given_back",
    },
    take: given.take,
    sentences: STANDING_SENTENCES,
    own: {
      code: STANDING_ALREADY_JOINED,
      // Sent only with a session kept under this harness id, which the server found current and this join's own.
      goOn: async () => await printAgain(io, { position: keeping.own?.position, take: given.take, own: true }),
    },
    keepBeside: async ({ state, home: kept }) => {
      try {
        await writeJoined(kept, {
          format: JOINED_FORMAT,
          server: state.server,
          workspace: state.workspace,
          topology: state.topology,
        });
        if (keyed !== undefined) {
          const session = { position: state.position, generation: state.generation };
          // Under the invite's own topology too, which the run says to set the variable to: kept under the variable's
          // alone, the session would be lost once a person did so, and the next join take a second seat (second review).
          // That one first, since keeping the session under the variable's takes its command id away: a write that
          // fails then leaves the id for a run again to replay, which comes back here (issue #516).
          if (state.topology !== keyed.topology) {
            // Whatever id is kept there, which a run under the other topology sent: its replay would bind a seat older
            // than this one (second review).
            await keepStandingSession(kept, {
              ...keyed,
              topology: state.topology,
              session,
              sent: keeping.sent,
              takes: "any id",
            });
          }
          await keepStandingSession(kept, { ...keyed, session, sent: keeping.sent });
        }
        return true;
      } catch (error) {
        // The session is the answer's whatever goes wrong here, so the line names its position (lead's ruling on
        // round two).
        io.stderr(
          `politburo: the session reported in as position ${state.position}, but where it joined could not be kept in ${kept} (${errorCode(error)}). ${keepingFix(error)} and ${goOnWith(state.position)}.\n`,
        );
        return false;
      }
    },
  });
  if (redeemed.kind === "enrolled" && redeemed.state.topology !== topology.value) {
    io.stderr(
      `politburo: this standing invite is for topology ${redeemed.state.topology}, not the ${topology.value} that ${ENV.topology} names, so the session joined ${redeemed.state.topology}. Set ${ENV.topology} to ${redeemed.state.topology} in the environment's settings, so the commands a person runs from it name the same topology.\n`,
    );
  }
  return await printJoined(io, {
    redeemed,
    held,
    server: server.value,
    by: "standing",
    rerun: keyed === undefined ? "not_promised" : "given_back",
  });
}

/** Prints what a session that joined is told, by an invite or by a standing invite. */
async function printJoined(
  io: PrintingIo,
  given: {
    readonly redeemed: Redeemed;
    readonly held: Awaited<ReturnType<typeof findState>>;
    readonly server: Server;
    readonly by: "invite" | "standing";
    /** Whether running the join again gives this session back: a standing join with no harness id keeps no command id. */
    readonly rerun: "given_back" | "not_promised";
  },
): Promise<ExitCode> {
  const { redeemed, held, server, by, rerun } = given;
  if (redeemed.kind === "ended") return redeemed.exit;
  const { state, home } = redeemed;
  // Read once where it joined is kept, so a session cut off in the read can still tell which server it is with.
  const read = await readEveryReturn(io, { enrolled: redeemed, json: false });
  if (read.kind === "ended") return read.exit;
  const { answer } = read;
  // One print, so a closed output is told once, with what the server took.
  let output =
    redeemed.claim === undefined ? "" : `${claimLine(redeemed.claim, { cli: io.cli, position: state.position })}\n`;
  if (redeemed.earlier) output += `${EARLIER[by]}\n`;
  // Said once, as join writes into a home that already held this session (its
  // server and position) and still holds it alone; a home of several
  // positions, or a session that names its own, is not shared this way
  // (22 Dec 2026, #163). Nor is one bound to a session: a binding kept for this
  // generation is a session's already. A claim kept binds the session that ran
  // join, as the call ends, only where the kit's hooks run, which join cannot
  // tell, so it is told both. A session told it was replaced is told nothing
  // of the home, as a session start is not (22 Dec 2026, #192).
  const homeLine =
    redeemed.ownListener === undefined &&
    held.ok &&
    held.value.server === state.server &&
    held.value.position === state.position &&
    !named(io) &&
    (await readBinding(home, state)) === undefined &&
    (await readStop(home, state)) === undefined
      ? redeemed.claim === undefined
        ? sharedHomeLine(state)
        : claimedHomeLine(io.cli, state)
      : undefined;
  if (homeLine !== undefined) output += `Politburo: ${homeLine}\n`;
  if (redeemed.earlier || homeLine !== undefined) output += "\n";
  output += await joinedText(io.cli, {
    server,
    home,
    state,
    opening: { kind: "joined", mail: answer.mail },
    ownListener: redeemed.ownListener,
  });
  const printed = await printAnswer(io, {
    text: output,
    json: false,
    taken: {
      said: `the session reported in as position ${positionName(state)}, and its state was kept: ${joinAgain(io.cli, { by, rerun, position: state.position, ownListener: redeemed.ownListener !== undefined })}.`,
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
const EARLIER: Readonly<Record<"invite" | "standing", string>> = {
  invite: [
    "Politburo: this home has joined with this invite before, so join gave back the session it took then, not a new one.",
    "That is what running join again is for. But if another session joined by this invite from this home, both are now one session.",
  ].join("\n"),
  // Kept per harness id, so only this conversation's own earlier join is
  // replayed. The server scopes the stored id by the invite, which the CLI
  // never reads, so it cannot tell a replay from a join by another invite.
  standing: [
    "Politburo: this conversation's earlier join --standing from this home kept its command id, so join sent it again under that id: that run lost its answer, got it, or is still going.",
    "With the same standing invite that gives back the session it took then; if the environment now gives another invite, the server took this as a new join.",
  ].join("\n"),
};

/**
 * How a session whose answer was lost goes on: a join by the same invite gives the session back with a new binding
 * claim, and so does a standing join under a harness id. A standing join without one keeps no command id, so running
 * it again would be a new join that may take a second seat: such a session prints its kept state instead.
 */
function joinAgain(
  cli: string,
  given: {
    readonly by: "invite" | "standing";
    readonly rerun: "given_back" | "not_promised";
    readonly position: string;
    readonly ownListener: boolean;
  },
): string {
  const recovery = given.ownListener ? "" : ", which gives this session back with a new binding claim";
  if (given.by === "invite") return `run ${cli} join again with the same invite to print what it says${recovery}`;
  if (given.rerun === "given_back") return `run \`${cli} join --standing\` again to print what it says${recovery}`;
  return `run \`${sessionCommand(cli, "join --again", given.position)}\` to print what it says`;
}

function named(io: PrintingIo): boolean {
  const position = io.env[ENV.position];
  return position !== undefined && position !== "";
}

type Parsed =
  | { readonly kind: "join"; readonly invite: string; readonly take: boolean }
  | { readonly kind: "again"; readonly position?: string; readonly take: boolean }
  | { readonly kind: "standing"; readonly take: boolean }
  | { readonly kind: "usage"; readonly message: string };

// The invite is the one positional argument, or `--again` alone, with the
// position whose session to print if it is named. An invite names its own
// position, so `--position` goes with `--again` only. A usage error repeats
// nothing given, which may be the invite pasted in a wrong place.
function parseJoin(args: readonly string[]): Parsed {
  let values: {
    readonly again?: boolean;
    readonly position?: string;
    readonly standing?: boolean;
    readonly [TAKE]?: boolean;
  };
  let positionals: readonly string[];
  try {
    ({ values, positionals } = parseArgs({ args: [...args], options: OPTIONS, strict: true, allowPositionals: true }));
  } catch {
    return { kind: "usage", message: `An unknown option, or one with a value it does not take. ${GIVE_ONE}` };
  }
  const [invite, ...more] = positionals;
  // The invite is in the environment's settings, never on a command line or standard input (#491).
  if (values.standing === true) {
    return invite !== undefined || values.again === true || values.position !== undefined
      ? { kind: "usage", message: `--standing takes no invite, --again or --position: ${STANDING_GIVEN}` }
      : { kind: "standing", take: values[TAKE] === true };
  }
  if (values.again === true) {
    if (invite !== undefined) return { kind: "usage", message: GIVE_ONE };
    const take = values[TAKE] === true;
    return values.position === undefined ? { kind: "again", take } : { kind: "again", position: values.position, take };
  }
  if (values[TAKE] !== undefined && invite === undefined) {
    return {
      kind: "usage",
      message: `--${TAKE} goes with --again, which takes a position back from what this home keeps, or with an invite given again. ${GIVE_ONE}`,
    };
  }
  if (values.position !== undefined) return { kind: "usage", message: GIVE_ONE };
  // With an invite, the option lets a session at work that runs its own join again, to read what only a report-in
  // reads, past the paragraph that run would otherwise end at (25 Dec 2026, #380 reopened).
  return invite === undefined || more.length > 0
    ? { kind: "usage", message: GIVE_ONE }
    : { kind: "join", invite, take: values[TAKE] === true };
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
 * that ran it, with no call to the server (but a heartbeat for a session
 * whose workspace was closed, as askOpened says) and no new generation: a session
 * whose person cleared its context, or started another in the same folder,
 * takes its position back without a new invite (25 Dec 2026, #380). It takes
 * nothing from a session at work: a binding whose listener runs on this
 * machine is left as it is, unless the long option says to take it, whether
 * the position is bound or not, and the run prints `atWorkParagraph` alone and
 * ends as a refusal, since the texts it prints otherwise would have the reader
 * arm a listener in the place of the one at work (25 Dec 2026, #380 reopened).
 * A matching harness and conversation identify this session's own listener.
 * Then print the texts without a claim or a second listener (#736).
 * A stop kept for the state still
 * wins, and nothing is claimed; so does a claim that still waits for its hook,
 * which is left as it is. Those two end with 0, as a bind
 * does: nothing failed, and its text says what to do. Two runs for one
 * position at the same moment can both find no claim waiting, and the later
 * claim is the one kept, so the earlier's hook binds nothing, which its claim
 * line and `status` say; the look narrows the window and is no lock.
 */
async function printAgain(
  io: PrintingIo,
  given: {
    readonly position?: string | undefined;
    readonly take: boolean;
    /**
     * Set where the server has just said the session is this conversation's
     * own (a standing join's), so a listener running for it is this
     * conversation's too, and the session goes on as it is.
     */
    readonly own?: true;
  },
): Promise<ExitCode> {
  const session = await openSession(io, { position: given.position });
  if (!session.ok) return failUsage(io, { json: false, message: session.error.message });
  const { server, home, state } = session.value;
  if ((await readStop(home, state))?.code === WORKSPACE_CLOSED) {
    const asked = await askOpened(io, session.value);
    if (asked !== "asked") return asked;
  }
  const listener = given.take ? undefined : await listenerHere(io, home, state);
  const text = await joinedText(io.cli, {
    server,
    home,
    state,
    opening: { kind: "again" },
    ownListener: listener?.own,
  });
  if ((await readStop(home, state)) !== undefined) return printAnswer(io, { text, json: false });
  if (listener?.own !== undefined) return printAnswer(io, { text, json: false });
  if (given.own === true && listener) {
    // A prompt that joins at each turn's start costs one call and no seat, and the session goes on (#483's design):
    // it is joined, and its listener runs, so nothing is to be armed or bound.
    return printAnswer(io, {
      text: `Politburo: this conversation's session is joined already, as position ${positionName(state)}, and its listener runs: carry on as that position. If no monitor of this session's own runs for it, or its instructions are gone, run \`${sessionCommand(io.cli, "join --again", state.position)}\`.\n`,
      json: false,
    });
  }
  if (listener) {
    // Without a match the texts would have the reader arm a listener in another session's place.
    io.stderr(
      `${atWorkParagraph(io.cli, { position: state.position, key: state.key, bound: await readBinding(home, state) })}\n`,
    );
    return EXIT.refused;
  }
  // A claim that waits is another run's, a join's or enrol's that is binding its session or one of this command's
  // own whose output was cut: replacing it would leave that call's hook nothing to bind with.
  if (await claimWaits(home, state, io.now())) {
    return printAnswer(io, {
      text: `Politburo: a binding claim for position ${positionName(state)} waits for the tool call that printed it, made by a join, an enrol or this command less than ${BINDING_CLAIM_LIFETIME_MS / 60_000} minutes ago, so this binds nothing. Once that call has ended, run \`${sessionCommand(io.cli, "status", state.position)}\` to see whether it bound; if it did not, run this again after the claim has lapsed.\n\n${text}`,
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
 * For a session whose workspace was closed: asks the server once whether it
 * is open again, by a heartbeat, which changes nothing but when the session
 * was last heard from. Answered, the stop is taken away, and `join --again`
 * goes on as for any session, binding the position to this one as itself,
 * with its token, its cursor and its mail, since the opening unbinds nothing
 * (#455, the owners on PR #464). Told a stop, it is kept, the closing's again
 * or a later session's, and printed as the server said it, whether or not it
 * could be kept. A stop that cannot be taken away ends with 4. Any other failure
 * is said as the call's, and the stop stays kept, since whether the workspace
 * is open is not known.
 */
async function askOpened(io: PrintingIo, session: Session): Promise<"asked" | ExitCode> {
  const { server, credential, home, state } = session;
  const result = await call({ server, operation: "heartbeat", body: {}, credential, answer: heartbeatAnswer });
  switch (result.kind) {
    case "ok":
      try {
        await dropStop({ home, session: state, code: WORKSPACE_CLOSED });
      } catch (error) {
        if (!isFileSystemError(error)) throw error;
        // Kept, the stop would print the closing's lines again, though the server has just answered.
        io.stderr(
          `politburo: the workspace is open again, but the stop kept for its closing could not be taken away from ${stopFile(home, state)} (${errorCode(error)}), so it is still kept and this session's hooks still say the workspace is closed: remove it and run this again.\n`,
        );
        return EXIT.fault;
      }
      return "asked";
    case "stop":
      await keepStopTold(io, { home, session: state, code: result.code, json: false });
      // The server's word, not the file's: a stop that could not be kept leaves the closing's on disk.
      return printAnswer(io, {
        text: [...replacedLines({ code: result.code, named: state, cli: io.cli }), ""].join("\n"),
        json: false,
      });
    case "refused":
    case "fault":
    case "network":
      return failCall(io, { json: false, failure: result, caller: "session" });
    default:
      return unreachable(result);
  }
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
    readonly ownListener?: number | undefined;
  },
): Promise<string> {
  const { server, home, state, opening } = given;
  const origin = new URL(server.base).origin;
  const command = (text: string): string => sessionCommand(cli, text, state.position);
  // After a compaction this session's own listener usually still runs, and join --again then ends at the paragraph,
  // which names the option; the line names it too, so the session is told before it needs it (#380 reopened).
  const again = `After a compaction or a restart, run \`${command("join --again")}\` to print all of this again, or \`${command(`join --again --${TAKE}`)}\` while a monitor this session armed for the position still runs.\n`;
  const stop = await readStop(home, state);
  if (stop !== undefined) {
    return [...replacedLines({ code: stop.code, named: state, cli }), ""].join("\n");
  }
  const before = [
    visibleLine(
      opening.kind === "joined"
        ? `Politburo: joined workspace ${server.workspace} at ${origin}.`
        : `Politburo: this session joined workspace ${server.workspace} at ${origin}.`,
    ),
    visibleLine(
      `It is position ${positionName(state)}: role ${state.role} in team ${state.team} of topology ${state.topology}, generation ${state.generation}.`,
    ),
    given.ownListener !== undefined
      ? ownListenerLine(cli, state.position, given.ownListener)
      : `Now arm the listener: run \`${listenerCommand(cli, state.position)}\` under the Monitor tool, once you have read and acked each notice listed below.`,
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
  const whole = `${before}Its role charter, as the control plane generated it:\n\n${charterText(charters.value.charters)}${again}`;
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

/** What unsetting the variable does: the join reads the next of {@link HARNESS_ID_VARIABLES} that is set, which a bad id never falls back to by itself (issue #521). */
function unsetting(variable: HarnessIdVariable): string {
  const later = HARNESS_ID_VARIABLES.slice(HARNESS_ID_VARIABLES.indexOf(variable) + 1);
  const [only, ...more] = later;
  if (only === undefined) return "Unset it to join without one";
  if (more.length === 0) return `Unset it to send ${only} instead, if it is set, or no id if it is not`;
  return `Unset it to send the first of ${later.join(" and ")} that is set instead, or no id if neither is`;
}
