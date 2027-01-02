import { link } from "node:fs/promises";
import { unreachable, visibleLine } from "@politburo/core";
import { z } from "zod";
import { type Options, parseOptions } from "../arguments/arguments.ts";
import { ENV, type Server, serverFrom, stateHome } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { type Io, utf8Text } from "../io/io.ts";
import {
  BindingBug,
  type BindOutcome,
  bindIfClaimed,
  claimedBy,
  claimWaits,
  isSessionId,
  NOTE_TOLD_SESSION_START_LIMIT_MS,
  noteTold,
  readBinding,
  TOLD_CLAIM_HELD,
  tidyBindingMoved,
  wasTold,
} from "../state/kept-binding.ts";
import { charterText, readCharters } from "../state/kept-charter.ts";
import {
  handOverSent,
  isFileSystemError,
  keepHeartbeatStarted,
  keepHeartbeatWindow,
  readHeartbeatStarted,
  readStop,
  withFileClaim,
  withHeartbeatClaim,
} from "../state/kept-heartbeat.ts";
import { readJoined } from "../state/kept-join.ts";
import {
  type KeptListener,
  keepListenerTold,
  LISTENER_ARMING_LOOK_MS,
  LISTENER_ARMING_WAIT_MS,
  LISTENER_CONFIRM_MS,
  LISTENER_PROMPT_SETTLE_MS,
  LISTENER_SEEN_LAPSE_MS,
  LISTENER_TELL_AGAIN_MS,
  type ListenerTold,
  listenerConfirmMs,
  listenerToldClaimFile,
  readListener,
  readListenerKept,
  readListenerTold,
  removeListenerTold,
  sameConversation,
} from "../state/kept-listener.ts";
import { retiredFor } from "../state/kept-retirement.ts";
import {
  ENVIRONMENT_POSITION_KEY,
  errorCode,
  findState,
  namedPosition,
  readStateAt,
  type SessionState,
  unreadableStateWhere,
} from "../state/state.ts";
import {
  atWorkParagraph,
  boundHomeLine,
  charterAgain,
  enrolStep,
  joinStep,
  listenerCommand,
  type NamedPosition,
  POSITION_RETIRED,
  positionName,
  replacedLines,
  reportInMailLine,
  sessionCommand,
  sharedHomeLine,
  standingInstructions,
  stopReason,
  stopVerb,
  WORKSPACE_CLOSED,
} from "./standing-instructions.ts";

// `politburo hook session-start`, `politburo hook tool-use`, `politburo hook
// prompt-submit` and `politburo hook stop`: the session kit's four hooks, which
// a project's Claude Code settings run at every session start, after every tool
// call, at every prompt and as each turn ends. They take part for the session
// without being asked each time: the first tells the agent who it is and what
// to arm, the second keeps it present, the third tells a session that answers
// without a tool call that its listener stopped, and the fourth holds a turn
// once when no listener runs (#538). Only the fourth ever holds a session, and
// never twice in a row. The first two end with 0, with a line for each thing
// that is wrong, or one line naming a bug that ended the hook, except the
// tool-use hook's one way to tell the agent something, exit 2, which Claude Code
// shows to the agent after the tool has run. The prompt hook always ends with 0,
// since its exit 2 would refuse the person's prompt, and prints only its one
// line, since what it prints joins the conversation at every prompt: a bug there
// is silent. The stop hook ends with 0 too, and prints only its answer, a block
// decision Claude Code reads from standard output: a bug there is silent and
// lets the turn end. They print nothing secret, and nothing from the
// server but the charter: the server, workspace and topology come from the
// environment, never from the repository, or from where a `join` kept that the
// session joined, and with neither they do nothing at all.

/** At most one heartbeat is started in this long, in milliseconds. */
export const HEARTBEAT_INTERVAL = 60_000;

/**
 * The exit code with which a tool-use hook tells the agent something:
 * Claude Code shows a `PostToolUse` hook's standard error to the agent when
 * it exits 2, after the tool has run, and blocks nothing. It is the CLI's
 * usage code by number; a hook never ends with a usage error otherwise.
 */
export const HOOK_TELLS_AGENT: ExitCode = EXIT.usage;

/**
 * The most characters of a hook's output Claude Code gives the agent whole;
 * past it the agent sees a preview of the first 2,000 and a file it is not
 * asked to read.
 */
export const HOOK_OUTPUT_MAX = 10_000;

/**
 * Room kept below `HOOK_OUTPUT_MAX` for the one line session start may add
 * after the charter it printed: that the session could not be kept as told,
 * or a bug that ended the hook. The first is the longer, near 280 characters
 * with the longest kind it names, and a test holds both to this bound.
 */
export const HOOK_LINE_RESERVE = 300;

const OPTIONS = { "hook-input": { type: "boolean" } } as const;

/**
 * The options the command parses, which its help is made from:
 * `--hook-input`, set by the hook lines the kit writes, reads the harness's
 * input for the hook from standard input. It is never read without it: an
 * agent's shell gives a command an open standard input, so a hook run there
 * by hand would wait for ever.
 */
export const HOOK_OPTIONS: Options = OPTIONS;

// Each hook the kit's lines name, by its name. A table, so the names are
// read from it and a test that runs every hook (#130) meets a new one.
const HOOKS: { readonly [name: string]: (io: Io, rest: readonly string[]) => Promise<ExitCode> } = {
  "session-start": (io, rest) =>
    neverFails({ io, which: "session-start", run: () => sessionStart(io, rest), bug: "told" }),
  "tool-use": (io, rest) => neverFails({ io, which: "tool-use", run: () => toolUse(io, rest), bug: "told" }),
  // Whatever a prompt's hook prints joins the conversation at every prompt, so its bug says nothing.
  "prompt-submit": (io, rest) =>
    neverFails({ io, which: "prompt-submit", run: () => promptSubmit(io, rest), bug: "silent" }),
  // A fault lets the turn end, and says nothing: a line there is no answer the harness reads.
  stop: (io, rest) => neverFails({ io, which: "stop", run: () => stopHook(io, rest), bug: "silent" }),
};

/** The hooks' names, in the table's order. */
export function hookNames(): readonly string[] {
  return Object.keys(HOOKS);
}

// Each hook's command, from the table, as "a, b, or c".
function hookList(cli: string): string {
  const named = hookNames().map((name) => `${cli} hook ${name}`);
  return named.length < 2 ? named.join("") : `${named.slice(0, -1).join(", ")}, or ${named.at(-1)}`;
}

export async function hook(io: Io, args: readonly string[]): Promise<ExitCode> {
  const [which, ...rest] = args;
  const named = which !== undefined && Object.hasOwn(HOOKS, which) ? HOOKS[which] : undefined;
  if (named !== undefined) return named(io, rest);
  // Not a hook's run, since the settings name one of the four: a person's mistake, told as one.
  return failUsage(io, {
    json: false,
    message: `Name the hook: ${hookList(io.cli)}.`,
  });
}

// A hook that throws would show Claude Code a failed hook on every tool call;
// it ends instead with one line naming what kind of error it was, never its
// message, which may hold a path.
async function neverFails(given: {
  readonly io: Io;
  readonly which: string;
  readonly run: () => Promise<ExitCode>;
  readonly bug: "told" | "silent";
}): Promise<ExitCode> {
  const { io, which, run, bug } = given;
  try {
    return await run();
  } catch (error) {
    if (bug === "told") io.stdout(bugLine(which, error));
    return EXIT.ok;
  }
}

/** The line a hook ends with for a bug: what kind of error it was, never its message, which may hold a path. */
function bugLine(which: string, error: unknown): string {
  const kind = error instanceof Error && !("code" in error) ? error.name : errorCode(error);
  return `politburo: the ${which} hook failed (${kindText(kind)}). It is a bug: report it, with this line.\n`;
}

/** The longest kind of error or code a hook's line names, so the line fits in `HOOK_LINE_RESERVE`. */
export const HOOK_KIND_MAX = 40;

/** An error's kind or code as a line shows it: visible, and cut to `HOOK_KIND_MAX`. */
function kindText(kind: string): string {
  // Each code point is shown on its own and counted by the code points it is shown as, so a cut
  // never lands inside an escape or halves a character outside the basic plane.
  const shown = Array.from(kind, (character) => Array.from(visibleLine(character)));
  if (shown.flat().length <= HOOK_KIND_MAX) return shown.flat().join("");
  let kept = "";
  let length = 0;
  for (const piece of shown) {
    if (length + piece.length > HOOK_KIND_MAX - 1) break;
    kept += piece.join("");
    length += piece.length;
  }
  return `${kept}…`;
}

/** The session a hook acts for: its server, state folder and state, or what to say instead. */
type Found =
  | { readonly kind: "unconfigured" }
  | {
      readonly kind: "line";
      readonly line: string;
      readonly stop?: true;
      /** Positions of the home this session held and has lost, told to stop beside the line (#210). */
      readonly lost?: Lost;
    }
  | { readonly kind: "none"; readonly server: Server; readonly unreadable?: string }
  | {
      readonly kind: "kept";
      readonly server: Server;
      readonly home: string;
      readonly state: SessionState;
      /** Other positions of the home this session held and has lost, each told to stop as a stop is. */
      readonly lost: Lost;
      readonly input: HookInput;
    };

/**
 * The positions of a home a session held and has lost, and the ones it still
 * holds, which the lines that tell it to stop as the lost name, so it carries
 * on as those (22 Dec 2026, #210). Of the lost, `retired` names those whose
 * kept stop says they are retired, by an apply (23 Dec 2026, #246) or the end
 * of their drain (#258), which are told so, and `closed` those whose kept stop
 * says the workspace is closed (#455), which are told to come back by
 * `join --again` once it opens, never that they were replaced.
 */
type Lost = {
  readonly positions: readonly string[];
  readonly held: readonly string[];
  readonly retired: readonly string[];
  readonly closed: readonly string[];
};

const NONE_LOST: Lost = { positions: [], held: [], retired: [], closed: [] };

type FoundKept = Extract<Found, { readonly kind: "kept" }>;

/**
 * What the harness told the hook, as far as the kit uses it: the session's id,
 * a session start's source, and a tool call's output. All absent when the hook
 * was run without `--hook-input`, or the input did not read.
 */
type HookInput = {
  readonly session?: string;
  readonly source?: string;
  readonly output?: string;
  /** Set when a subagent made the tool call: the harness names it in `agent_id`. */
  readonly subagent?: true;
  /**
   * Set when the harness says, with `stop_hook_active: false`, that no Stop
   * hook holds the turn already: the one stop a Stop hook may hold.
   */
  readonly firstStop?: true;
};

// Each key is read on its own, and one of another type is left out, not a
// reason to read none: the harness's input grows by event and by version.
const hookInputSchema = z.looseObject({
  session_id: z.unknown().exactOptional(),
  source: z.unknown().exactOptional(),
  tool_response: z.unknown().exactOptional(),
  agent_id: z.unknown().exactOptional(),
  stop_hook_active: z.unknown().exactOptional(),
});

async function readHookInput(io: Io, read: "read" | "skip"): Promise<HookInput> {
  if (read === "skip" || io.stdinIsTerminal) return {};
  const text = utf8Text(await io.stdin());
  if (text === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  const parsed = hookInputSchema.safeParse(value);
  if (!parsed.success) return {};
  const { session_id, source, tool_response, agent_id, stop_hook_active } = parsed.data;
  return {
    ...(isSessionId(session_id) ? { session: session_id } : {}),
    ...(typeof source === "string" ? { source } : {}),
    ...(tool_response === undefined ? {} : { output: JSON.stringify(tool_response) }),
    ...(agent_id === undefined ? {} : { subagent: true as const }),
    // Only false is a first stop: a key the harness leaves out, or one whose type it changes, never loops a session.
    ...(stop_hook_active === false ? { firstStop: true as const } : {}),
  };
}

async function findSession(io: Io, args: readonly string[]): Promise<Found> {
  const home = stateHome({ env: io.env, home: io.home });
  const url = io.env[ENV.url];
  const urlSet = url !== undefined && url !== "";
  // A session that joined from a paste has no server in its environment, only
  // where it joined, kept in its home; with neither, this checkout is not
  // taking part, and the hook is silent.
  const joined = await readJoined(home);
  if (!urlSet && !joined.ok && joined.error.code === "joined_absent") return { kind: "unconfigured" };
  const options = parseOptions(args, OPTIONS);
  if (!options.ok) return { kind: "line", line: options.error.message };
  const workspaceSet = io.env[ENV.workspace] !== undefined && io.env[ENV.workspace] !== "";
  if ((!urlSet || !workspaceSet) && !joined.ok && joined.error.code === "joined_unreadable") {
    return {
      kind: "line",
      line: `Where this session joined, kept in ${joined.error.file}, cannot be read: run join again with the invite it joined with, or ask an owner of the topology for a new one.`,
    };
  }
  const server = serverFrom({
    env: io.env,
    url: undefined,
    workspace: undefined,
    kept: joined.ok ? joined.value : undefined,
  });
  if (!server.ok) {
    return {
      kind: "line",
      // The hook takes no options, so the message's hint of one is left out.
      line: `${server.error.message.replace(/ or pass --[a-z]+/, "")} The control plane is not configured right for this session: tell the person who started it.`,
    };
  }
  const named = namedPosition({ flag: undefined, env: io.env });
  if (!named.ok) return { kind: "line", line: `${ENVIRONMENT_POSITION_KEY} Tell the person who started this session.` };
  const found = await findState({ home, workspace: server.value.workspace, position: named.value });
  const input = await readHookInput(io, options.value["hook-input"] === true ? "read" : "skip");
  const notices = input.session === undefined ? [] : await retiredFor(home, server.value, input.session, io.now());
  if (notices === undefined) {
    return {
      kind: "line",
      stop: true,
      line: "A retirement notice for this session cannot be read. Do not act as a position here. Ask the person who started this session to repair the notice.",
    };
  }
  if (notices.length > 0) {
    const positions = found.ok
      ? [found.value.position]
      : found.error.code === "state_ambiguous"
        ? found.error.positions
        : [];
    return chooseAmong({ io, server: server.value, home, positions, input, notices });
  }
  if (!found.ok) {
    switch (found.error.code) {
      case "state_absent":
        return { kind: "none", server: server.value };
      case "state_unreadable":
        return {
          kind: "none",
          server: server.value,
          unreadable: `The session's state ${unreadableStateWhere(found.error)} cannot be read: report in again.`,
        };
      case "state_ambiguous": {
        return chooseAmong({ io, server: server.value, home, positions: found.error.positions, input });
      }
      case "state_position_invalid":
        return {
          kind: "line",
          line: `${ENV.position} does not name a position id. Tell the person who started this session.`,
        };
      case "state_key_unknown":
      case "state_key_ambiguous":
        throw new Error("findState was given a key from POLITBURO_POSITION, which namedPosition refuses");
      default:
        return unreachable(found.error);
    }
  }
  // Kept for another server: no session for this one, and its token is never sent here.
  if (found.value.server !== server.value.base) return { kind: "none", server: server.value };
  // With no position named, the one the home holds is every sharing session's while no session is bound to it.
  return {
    kind: "kept",
    server: server.value,
    home,
    state: found.value,
    lost: NONE_LOST,
    input,
  };
}

/**
 * The session a hook acts for in a home that keeps several positions in the
 * workspace and none named: the one whose claim the tool call printed, which
 * the call joined as; else the one whose binding names this session; else one
 * this session was told that is now bound to another, which tells it to stop
 * (22 Dec 2026, #199). With none of these, a session every position is bound
 * away from is told none is its own, and one that some unbound position may
 * belong to, or with no session id to compare, acts as no position and is
 * told so: an unbound position is every session's in a home of one, but
 * which of several is this session's no hook can tell.
 */
async function chooseAmong(given: {
  readonly io: Io;
  readonly server: Server;
  readonly home: string;
  readonly positions: readonly string[];
  readonly notices?: readonly string[];
  readonly input: HookInput;
}): Promise<Found> {
  const { io, server, home, positions, input, notices = [] } = given;
  const severalLine: Found = {
    kind: "line",
    // Sessions that share one environment cannot each set a variable, so the line says only what is true.
    line: `Several positions are kept in this home in workspace ${server.workspace} (${positions.join(", ")}), and none is named, so the hooks cannot tell which is this session's and act as no position: carry on with this session's work, and tell the person who started it.`,
  };
  const { session, output } = input;
  if (session === undefined) return severalLine;
  const states: { readonly state: SessionState; readonly bound: string | undefined }[] = [];
  let unreadable = false;
  for (const position of positions) {
    // A cleanup interrupted after writing a notice can leave a state without its stop.
    if (notices.includes(position)) continue;
    const read = await findState({ home, workspace: server.workspace, position });
    // A state that does not read, or one kept for another server, is no session for this one.
    if (!read.ok) unreadable = true;
    if (!read.ok || read.value.server !== server.base) continue;
    states.push({ state: read.value, bound: await readBinding(home, read.value) });
  }
  // Every position kept for another server: no session for this one, as in a home of one.
  if (notices.length === 0 && states.length === 0 && !unreadable) return { kind: "none", server };
  // One for this server, the rest read and kept for another: a home of one, as findSession gives it.
  const [only] = states;
  if (notices.length === 0 && states.length === 1 && only !== undefined && !unreadable) {
    return { kind: "kept", server, home, state: only.state, lost: NONE_LOST, input };
  }
  // A position this session held and lost: replaced there, which a command it ran kept as a stop, or bound
  // to another session after this one was told it. One bound to no session is every sharing session's, so a
  // stop kept there is lost to each that was told it (22 Dec 2026, #210). Each is told to stop, and the
  // session acts as the one that remains.
  const lost: SessionState[] = [];
  // A lost position whose kept stop says it was retired, by an apply or its drain's end, is told so, not that it was replaced.
  const retired: string[] = [];
  // One whose kept stop says the workspace is closed is told to come back once it opens, but only while the
  // position is this session's or no session's: one another session took before the closing is that session's
  // stop, and told to this one, `join --again` would take it back from it (#455, the second review of PR #468).
  const closed: string[] = [];
  for (const { state, bound } of states) {
    const stop = await readStop(home, state);
    const isLost =
      bound === session
        ? stop !== undefined
        : bound === undefined
          ? stop !== undefined && (await wasTold(home, state, session))
          : await wasTold(home, state, session);
    if (isLost) lost.push(state);
    if (isLost && stop?.code === POSITION_RETIRED) retired.push(state.position);
    if (isLost && stop?.code === WORKSPACE_CLOSED && (bound === undefined || bound === session))
      closed.push(state.position);
  }
  retired.push(...notices);
  const allLost = [...lost.map((state) => state.position), ...notices];
  const own = states.filter(({ state, bound }) => bound === session && !lost.includes(state));
  // Held: every position this session is bound to and has not lost, the one acted as first when it is not
  // lost, so a call that joined as another position names them all. When the one acted as is lost too, its
  // stop follows, and the others are still named as held (22 Dec 2026, #210).
  const kept = (state: SessionState): Found => {
    const others = own.map(({ state: other }) => other.position).filter((each) => each !== state.position);
    return {
      kind: "kept",
      server,
      home,
      state,
      lost: {
        positions: allLost.filter((position) => position !== state.position),
        retired,
        closed,
        held: lost.includes(state) ? others : [state.position, ...others],
      },
      input,
    };
  };
  const now = io.now();
  if (output !== undefined) {
    for (const { state } of states) {
      if (await claimedBy({ home, session: state, output, now })) return kept(state);
    }
  }
  // A session that joined as two positions of one home, each as its own call, cannot be told which it acts as now.
  if (own.length > 1) {
    const held = own.map(({ state }) => state.position);
    return {
      kind: "line",
      line: `This session joined as several positions in this home in workspace ${server.workspace} (${held.join(", ")}), so the hooks cannot tell which it acts as now and act as none: carry on with this session's work, and tell the person who started it.`,
      // Still told the positions it lost, as a session left with one is (22 Dec 2026, #210).
      lost: { positions: allLost, held, retired, closed },
    };
  }
  if (own[0] !== undefined) return kept(own[0].state);
  if (notices.length > 0) {
    return {
      kind: "line",
      line: "This session holds no active position here.",
      lost: { positions: allLost, held: [], retired, closed },
    };
  }
  // An unbound position not lost, or one whose state did not read, may be this session's: the hooks act as
  // none, and still tell the positions it lost.
  const open = states.some(({ state, bound }) => bound === undefined && !lost.includes(state));
  if (unreadable || open)
    return lost.length === 0
      ? severalLine
      : { ...severalLine, lost: { positions: allLost, held: [], retired, closed } };
  // Nothing remains: the first lost position tells its stop, as in a home of one, and the rest as lost.
  if (lost[0] !== undefined) return kept(lost[0]);
  const rejoin =
    input.source === "clear"
      ? "A session that was cleared is a new session: to take a position, ask an owner of the topology for a fresh invite and join with it."
      : "To take a position, ask an owner of the topology for a fresh invite and join with it.";
  const free: SessionState[] = [];
  for (const { state } of states) if (await isFree(io, home, state)) free.push(state);
  // A key can be long and a home can keep many positions: past the bound Claude Code shows the agent only a
  // preview, so the line names each by its id alone there, as it did before keys (#374).
  const line = (name: (named: NamedPosition) => string): string =>
    `Every position in this home in workspace ${server.workspace} (${states.map(({ state }) => name(state)).join(", ")}) belongs to another session, which joined as it; this session joined as none, and must not act as any of them: carry on with its work. ${rejoin}${free.map((named) => ` ${takeBack(io.cli, { position: named.position, shown: name(named) })}`).join("")}`;
  const named = line(positionName);
  return {
    kind: "line",
    line: named.length <= HOOK_OUTPUT_MAX - HOOK_LINE_RESERVE ? named : line(({ position }) => position),
  };
}

/**
 * Keeps a start's session as told its position, so that a later join that
 * binds the position to another session tells this one to stop, and says so
 * when it cannot be kept. Printed after the start's own text, so a bug in
 * keeping it costs the session no more than the told list.
 */
async function keepToldAtStart(
  io: Io,
  found: { readonly home: string; readonly state: SessionState; readonly input: HookInput },
): Promise<void> {
  const { session } = found.input;
  // Kept so that, if a later join binds the state to another session, this one is told to stop.
  const noted =
    session === undefined
      ? undefined
      : await tryKeeping(() =>
          noteTold({
            home: found.home,
            session: found.state,
            harnessSession: session,
            sleep: io.sleep,
            clock: io.now,
            limit: NOTE_TOLD_SESSION_START_LIMIT_MS,
          }),
        );
  // Refused by the file system, or the list's claim held past the wait: either way this session was not kept,
  // unless an earlier hook of the same session kept it, which a refused write never looked for. A list the file
  // system will not read either is taken as not holding it.
  const notKept = noted?.kind === "not_kept" ? noted.reason : noted?.value;
  const toldBefore =
    noted?.kind === "not_kept" && session !== undefined
      ? await tryKeeping(() => wasTold(found.home, found.state, session))
      : undefined;
  if (notKept !== undefined && !(toldBefore?.kind === "kept" && toldBefore.value)) {
    io.stdout(
      `politburo: that this session was told its position could not be kept (${kindText(notKept)}), so it would not be told to stop if a later join bound the position to another session. ${notKept === TOLD_CLAIM_HELD ? "Another session's hook held the list of sessions told it" : "Make the home's sessions folder writable"}; the session's next start tries again.\n`,
    );
  }
}

/**
 * `politburo hook session-start`: run at every start, resume, clear and
 * compaction, and printing the same each time, since a restart ends every
 * process and a compaction drops the conversation's copy of the charter, but
 * for the line about the listener: a compaction whose listener still runs, in
 * the session bound to the position, is told it is armed already instead of
 * to arm it (25 Dec 2026, #348).
 * Claude Code gives a `SessionStart` hook's standard output to the agent.
 */
async function sessionStart(io: Io, args: readonly string[]): Promise<ExitCode> {
  const found = await findSession(io, args);
  switch (found.kind) {
    case "unconfigured":
      return EXIT.ok;
    case "line":
      io.stdout(`${lostLines(found.lost ?? NONE_LOST, io.cli)}politburo: ${visibleLine(found.line)}\n`);
      return EXIT.ok;
    case "none":
      io.stdout(reportInText(io.cli, found.server, found.unreadable));
      return EXIT.ok;
    case "kept": {
      // Read once, so whose session this is and whether the home is shared are decided from the same binding.
      const bound = await readBinding(found.home, found.state);
      const other = await otherSessionLine({ ...found, io, bound });
      if (other !== undefined) {
        io.stdout(`${lostLines(found.lost, io.cli)}${other.line}`);
        return EXIT.ok;
      }
      // A listener for the position runs on this machine, and this start is not of the session bound to it: the texts
      // would have this one arm a listener in the place of the one at work, which then goes deaf, so the paragraph is
      // printed alone. A start with no id to tell it by is told so too. It ends with 0, as a start does, since
      // Claude Code shows the agent a start's output only then (25 Dec 2026, #380 reopened). A stop kept for the
      // position wins, as it does for join --again: the texts below tell it, and nothing of it is to be armed. The start's
      // session is kept as told the position, as below, since the session at work may be this one: if another then
      // takes the position, this one is told to stop where its agent sees it (second review). A position bound to
      // another session reaches here only from a start that names none, which keeps nothing.
      if (
        !(bound !== undefined && bound === found.input.session) &&
        (await readStop(found.home, found.state)) === undefined &&
        (await listenerRuns(io, found.home, found.state))
      ) {
        io.stdout(
          `${lostLines(found.lost, io.cli)}${atWorkParagraph(io.cli, {
            position: found.state.position,
            key: found.state.key,
            bound,
            resumed: found.input.source === "resume",
          })}\n`,
        );
        await keepToldAtStart(io, found);
        return EXIT.ok;
      }
      // The home's one position is every sharing session's only while no session is bound to it; once one is,
      // a start with no id to tell this session from another is told whose it is (22 Dec 2026, #192). A start
      // that names its position is told so too, since the kit's own step after enrol names it for that one
      // run (22 Dec 2026, #210).
      const homeLine =
        bound === undefined
          ? sharedHomeLine(found.state)
          : found.input.session === undefined
            ? boundHomeLine(found.state)
            : undefined;
      // Printed first, so a bug in keeping the session as told costs it no more than the told list.
      io.stdout(
        // Named whatever the home holds now, and whether or not the environment named it, since the report-in
        // steps name it for one command alone: so a later join of another position into it refuses none of them.
        await keptText(io.cli, {
          ...found,
          homeLine,
          position: found.state.position,
          // Only the session bound to the position is told so: in a home no session is bound to, the listener kept may
          // be another sharing session's.
          armed:
            found.input.source === "compact" &&
            bound !== undefined &&
            bound === found.input.session &&
            (await listenerRuns(io, found.home, found.state)),
        }),
      );
      await keepToldAtStart(io, found);
      return EXIT.ok;
    }
    default:
      return unreachable(found);
  }
}

/**
 * The one line a session gets when the state is bound to another session, or
 * `undefined` when it is this session's: bound to its id, or bound to none, as
 * every state was before bindings, or the harness gave no id to compare. A
 * session told the position before, at its start or by the call that bound
 * it, is told to stop; any other, that the position is not its own.
 */
async function otherSessionLine(found: {
  readonly io: Pick<Io, "cli" | "machine" | "now">;
  readonly home: string;
  readonly state: SessionState;
  readonly input: HookInput;
  /** The harness session the state's binding of its generation names, as `readBinding` read it. */
  readonly bound: string | undefined;
}): Promise<{ readonly kind: "stop" | "not_its_own"; readonly line: string } | undefined> {
  const { io, home, state, input, bound } = found;
  if (input.session === undefined) return undefined;
  if (bound === undefined || bound === input.session) return undefined;
  if (await wasTold(home, state, input.session)) {
    return {
      kind: "stop",
      line: `politburo: position ${positionName(state)} in this home is now bound to another session, which joined as it after this one was told it. Stop working as position ${positionName(state)}: send and ack nothing more as it, and do not arm its listener. To take it back while the topology still holds it, ask an owner of the topology for a fresh invite and join with it; once it is retired, ask them which position to staff instead.\n`,
    };
  }
  const rejoin =
    input.source === "clear"
      ? "A session that was cleared is a new session: to take the position again, ask an owner of the topology for a fresh invite and join with it."
      : "To take the position, ask an owner of the topology for a fresh invite and join with it.";
  const free = (await isFree(io, home, state))
    ? ` ${takeBack(io.cli, { position: state.position, shown: positionName(state) })}`
    : "";
  return {
    kind: "not_its_own",
    line: `Politburo: position ${positionName(state)} in this home belongs to another session, which joined as it; this session did not, and must not act as it: carry on with its work. ${rejoin}${free}\n`,
  };
}

/**
 * Whether a session that is not the position's may be offered it back with
 * `join --again` (25 Dec 2026, #380): no stop is kept for it, since a stop
 * wins, and no listener runs for it on this machine, so no session there is
 * seen at work as it, and no binding claim for it waits for its hook, which
 * `join --again` leaves alone. A session at work elsewhere, or one whose
 * listener is not armed, is not seen, which is why the offer waits for the
 * person's word.
 */
async function isFree(io: Pick<Io, "machine" | "now">, home: string, state: SessionState): Promise<boolean> {
  if ((await readStop(home, state)) !== undefined) return false;
  if (await claimWaits(home, state, io.now())) return false;
  return !(await listenerRuns(io, home, state));
}

function takeBack(cli: string, named: { readonly position: string; readonly shown: string }): string {
  return `No listener for position ${named.shown} runs on this machine: only if your person says this session is to take it, run \`${sessionCommand(cli, "join --again", named.position)}\`, which binds it to this session with no invite.`;
}

function reportInText(cli: string, server: Server, unreadable: string | undefined): string {
  return [
    ...(unreadable === undefined ? [] : [`politburo: ${visibleLine(unreadable)}`]),
    `Politburo: no session is kept here for workspace ${server.workspace} at ${visibleLine(server.base)}. To report in:`,
    "1. Take the invite or the enrolment code from this session's first prompt. If it carries neither, ask the person who started this session for an invite.",
    `2. With an invite, run ${joinStep(cli)}: it reports in and prints the role charter, the standing instructions and the listener to arm. Follow the charter.`,
    `3. With an enrolment code, run ${enrolStep(cli)}, then \`${ENV.position}=<the position id enrol printed> ${cli} hook session-start\`: it prints the role charter, the standing instructions and the listener to arm. Follow the charter.`,
    "If this session was not started to take part in the control plane, its first prompt carries neither: carry on with its work and leave this be.",
    "",
  ].join("\n");
}

async function keptText(
  cli: string,
  found: {
    readonly server: Server;
    readonly home: string;
    readonly state: SessionState;
    readonly homeLine: string | undefined;
    /** The position the printed commands name, so they work whatever else the home comes to keep. */
    readonly position: string;
    /** The positions this session lost, whose lines are printed first and counted towards the output's bound. */
    readonly lost: Lost;
    /** Whether a compaction found this session's listener still running, which is told so instead of arming a second. */
    readonly armed: boolean;
  },
): Promise<string> {
  const { server, home, state, homeLine, position, armed } = found;
  const stop = await readStop(home, state);
  // Read after the lost were chosen: a stop kept since for the position acted as takes it out of those held,
  // so the lines for the lost say so, as the tool-use hook's do, and do not contradict the stop that follows.
  const lost = lostLines(stop === undefined ? found.lost : stoppedAs(found.lost, state.position), cli);
  if (stop !== undefined) {
    return [
      ...(lost === "" ? [] : [lost.slice(0, -1)]),
      ...replacedLines({ code: stop.code, named: state, cli }),
      "",
    ].join("\n");
  }
  const charters = await readCharters(home, state);
  // What the agent must see whatever the charter's length comes first, after the positions it lost.
  const before = [
    ...(lost === "" ? [] : [lost.slice(0, -1)]),
    `Politburo: this session is enrolled in workspace ${server.workspace} at ${visibleLine(server.base)}.`,
    ...(homeLine === undefined ? [] : [homeLine]),
    armed
      ? `Your listener is armed already: \`${listenerCommand(cli, position)}\` still runs from before this compaction, so do not arm a second one; arm it again when its monitor ends, as the standing instructions say.`
      : `Now arm the listener: run \`${listenerCommand(cli, position)}\` under the Monitor tool, once you have read and acked each notice enrol or join listed.`,
    "",
    // After the standing instructions, in the order join prints the same state.
    standingInstructions(cli, position),
    reportInMailLine((text) => sessionCommand(cli, text, position)),
    "",
  ].join("\n");
  if (!charters.ok) {
    return `${before}The charter kept for this session cannot be printed (${charters.error.code}): ${charterAgain(cli, position)}\n`;
  }
  const whole = `${before}Its role charter, as the control plane generated it:\n\n${charterText(charters.value.charters)}`;
  // Past the bound Claude Code shows the agent only a preview, which would cut the charter short. The lines
  // for lost positions are in it, so they count too (22 Dec 2026, #210).
  return whole.length <= HOOK_OUTPUT_MAX - HOOK_LINE_RESERVE
    ? whole
    : `${before}Its role charter is too long to print here: read it whole with \`${sessionCommand(cli, "charter", position)}\`.\n`;
}

/**
 * `politburo hook tool-use`: run after every tool call. It tells the agent a
 * stop a session command learned and kept through `keepStopTold`; otherwise, when a minute has passed since
 * it last started one by the time kept on disk, it keeps the time and starts
 * `politburo heartbeat` detached, and returns without waiting for it.
 * Claude Code does not give a `PostToolUse` hook's standard output to the
 * agent, so a line it prints on exit 0 is for a person reading the
 * transcript; a stop is told on standard error with exit 2.
 */
async function toolUse(io: Io, args: readonly string[]): Promise<ExitCode> {
  const found = await findSession(io, args);
  switch (found.kind) {
    case "unconfigured":
    // No session yet: the session-start hook has said how to report in.
    case "none":
      return EXIT.ok;
    case "line": {
      if (found.stop) {
        io.stderr(`politburo: ${visibleLine(found.line)}\n`);
        return HOOK_TELLS_AGENT;
      }
      io.stdout(`politburo: ${visibleLine(found.line)}\n`);
      const lost = lostLines(found.lost ?? NONE_LOST, io.cli);
      if (lost === "") return EXIT.ok;
      // Told after every tool call, as a stop is, though the hooks act as none of the positions it holds.
      io.stderr(lost);
      return HOOK_TELLS_AGENT;
    }
    case "kept": {
      const { home, state, input } = found;
      const { session, output } = input;
      // The agent's own call of join or enrol printed the claim: this session is the one that joined.
      const call = session !== undefined && output !== undefined ? { harnessSession: session, output } : undefined;
      const now = io.now();
      let bound: Awaited<ReturnType<typeof tryKeeping<BindOutcome>>>;
      try {
        bound = await tryKeeping(() =>
          bindIfClaimed({ home, session: state, call, now, sleep: io.sleep, clock: io.now }),
        );
      } catch (error) {
        // Any other bug, as in taking away a lapsed claim, which every session's hook does, is told to a person.
        // Untested: of the faults a test can inject, only a failing sleep is met inside binding, in keeping
        // the told list (a failing detached start comes after it), so every bug a test can raise here is a
        // BindingBug, and no test fails with this line removed. A seam for taking a claim away would make
        // it testable, and is not worth one.
        if (!(error instanceof BindingBug)) throw error;
        // The agent's own join or enrol just told it that it holds the position, so the bug reaches it too.
        // It may have been met before the binding was written, so the hook does not go on to keep the
        // session present as bound; running the join or enrol again binds it.
        io.stderr(
          `${bugLine("tool-use", error.cause)}politburo: this session may not be bound to its position. Run the same join or enrol again: it gives the same session back.\n`,
        );
        return HOOK_TELLS_AGENT;
      }
      if (bound.kind === "not_kept") {
        // The agent's own join or enrol just told it that it holds the position, so it is told this too.
        io.stderr(
          `politburo: this session could not be bound to its position (${kindText(bound.reason)}), so the hooks may treat another session in this home as holding it. Make the home's sessions folder writable and run the same join or enrol again: it gives the same session back.\n`,
        );
        return HOOK_TELLS_AGENT;
      }
      // Bound, so the hook carries on to keep it present; but a later join that moved the position away
      // would tell it only on standard output, so the agent is told this, with exit 2, however it ends,
      // a bug met afterwards included.
      const untold = bound.value.kind === "bound" ? bound.value.untold : undefined;
      const untidy = untidyOf(bound.value);
      if (untold === undefined) {
        const ended = await afterBinding(io, { ...found, untidy, now });
        if (found.lost.positions.length === 0) return ended.exit;
        // Told after every tool call, as a stop is, while the session acts as the position that remains. A
        // stop afterBinding told for that position too, read since the lost were chosen, takes it out of those held.
        io.stderr(lostLines(ended.stop === "told" ? stoppedAs(found.lost, found.state.position) : found.lost, io.cli));
        return HOOK_TELLS_AGENT;
      }
      // Binding is done first, so the lines for the lost know whether it told a stop for the position acted as,
      // and do not tell the session to carry on as a position it must stop as.
      let ended: Present | undefined;
      let bug: string | undefined;
      try {
        ended = await afterBinding(io, { ...found, untidy, now });
      } catch (error) {
        bug = bugLine("tool-use", error);
      }
      io.stderr(lostLines(ended?.stop === "told" ? stoppedAs(found.lost, found.state.position) : found.lost, io.cli));
      // A stop told for the position acted as ends what this line would advise: the same join or enrol gives
      // back the session just told to stop, so the line is left out then.
      if (ended?.stop !== "told")
        io.stderr(
          `politburo: this session is bound to its position, but could not be kept as told it (${kindText(untold)}), so it would not be told to stop if a later join bound the position to another session. ${untold === TOLD_CLAIM_HELD ? "Another session's hook held the list of sessions told it; run" : "Make the home's sessions folder writable and run"} the same join or enrol again: it gives the same session back.\n`,
        );
      if (bug !== undefined) io.stderr(bug);
      return HOOK_TELLS_AGENT;
    }
    default:
      return unreachable(found);
  }
}

/**
 * The lost and held once a stop is told for the position acted as: that one
 * is no longer held, and every other it still holds is, so the lines name
 * what the session may carry on as (22 Dec 2026, #210).
 */
function stoppedAs(lost: Lost, position: string): Lost {
  return { ...lost, held: lost.held.filter((each) => each !== position) };
}

/**
 * A stop line for each position of the home this session held and has lost
 * (#199), which says plainly that it stops as that position alone and carries
 * on as the ones it still holds (22 Dec 2026, #210).
 */
function lostLines(lost: Lost, cli: string): string {
  const [one, ...more] = lost.held;
  const carryOn =
    one === undefined
      ? undefined
      : more.length === 0
        ? `Carry on as position ${one}, which this session still holds.`
        : `Carry on as the positions this session still holds (${lost.held.join(", ")}).`;
  return lost.positions
    .map((position) => {
      if (lost.closed.includes(position)) {
        const head = `politburo: position ${position} in this home is stopped: the server's owner closed the workspace, which took nothing away. Send and ack nothing more as it and end its listener until the workspace is opened, then run ${cli} join --again --position ${position}, which comes back as it, with its mail.`;
        // Nothing of the positions still held: while the workspace is closed they are closed too, so carrying on
        // as them is untrue, and once it is open the one join --again took back works, so calling it closed is
        // untrue, and the stop is kept until each runs join --again (the second review of PR #468, both rounds).
        return `${head}\n`;
      }
      const why = lost.retired.includes(position)
        ? "it is retired, by an apply, the end of its drain or the end of its group session, and no session holds it again"
        : "it was replaced there, or the position is now bound to another session";
      const head = `politburo: position ${position} in this home is no longer this session's: ${why}.`;
      return carryOn === undefined
        ? `${head} Stop working as that position: send and ack nothing more as it, and end its listener.\n`
        : `${head} Stop working as ${position} alone: send and ack nothing more as it, and end its listener. ${carryOn}\n`;
    })
    .join("");
}

/** Which of the binding's clean-ups failed, with the file system's code. */
type UntidyLines = { readonly claim: string | undefined; readonly bindings: string | undefined };

function untidyOf(outcome: BindOutcome): UntidyLines {
  return {
    claim: outcome.untidyClaim,
    bindings: outcome.kind === "bound" ? outcome.untidyBindings : undefined,
  };
}

/**
 * How the tool-use hook ended once bound, and whether it told a stop for the
 * position acted as: exit 2 tells a listener's end too (#255), which leaves
 * the position the session's own.
 */
type Present = { readonly exit: ExitCode; readonly stop: "told" | "none" };

/** The tool-use hook once binding is done: its clean-ups, a line about another session, and presence. */
async function afterBinding(
  io: Io,
  given: FoundKept & { readonly untidy: UntidyLines; readonly now: number },
): Promise<Present> {
  const { home, state, untidy, now } = given;
  // Every session's hook meets a clean-up, so it is told to a person and the hook carries on.
  if (untidy.claim !== undefined) {
    io.stdout(
      `politburo: a binding claim could not be taken away (${kindText(untidy.claim)}). Make the home's sessions folder writable.\n`,
    );
  }
  if (untidy.bindings !== undefined) {
    io.stdout(
      `politburo: an earlier generation's binding could not be taken away (${kindText(untidy.bindings)}). Make the home's sessions folder writable.\n`,
    );
  }
  const tidied = await tryKeeping(() => tidyBindingMoved(home, state, now));
  if (tidied.kind === "not_kept") {
    io.stdout(`politburo: a lapsed binding marker could not be taken away (${kindText(tidied.reason)}).\n`);
  }
  const other = await otherSessionLine({ ...given, io, bound: await readBinding(home, state) });
  if (other?.kind === "stop") {
    // Told after every tool call, as a stop is, since exit 2 reaches only the model that made the call.
    io.stderr(other.line);
    return { exit: HOOK_TELLS_AGENT, stop: "told" };
  }
  if (other !== undefined) {
    // For a person reading the transcript: the agent was told at the session's start.
    io.stdout(other.line);
    return { exit: EXIT.ok, stop: "none" };
  }
  return keepPresent(io, given);
}

async function keepPresent(io: Io, found: FoundKept): Promise<Present> {
  const { home, state } = found;
  const stop = await readStop(home, state);
  if (stop !== undefined) {
    // Told after every tool call, not once: a subagent's tool calls run this
    // hook too, and exit 2 shows the line only to the model that made the
    // call. No more heartbeats are sent, which would only be told to stop again.
    io.stderr(
      // The position is named, since the lines for a session's other positions can follow it (#250).
      stop.code === WORKSPACE_CLOSED
        ? `politburo: this session must stop (${visibleLine(stop.code)}): ${stopReason(stop.code, state)}. Stop working as position ${positionName(state)} while it is closed: send and ack nothing more as it, and do not arm its listener. A person will say when it is open again: then run \`${sessionCommand(io.cli, "join --again", state.position)}\`.\n`
        : `politburo: this session ${stopVerb(stop.code)} (${visibleLine(stop.code)}): ${stopReason(stop.code, state)}. Stop working as position ${positionName(state)}: send and ack nothing more as it, and do not arm its listener.\n`,
    );
    return { exit: HOOK_TELLS_AGENT, stop: "told" };
  }
  const ended = await keepHeartbeat(io, found);
  const told = await tellListenerGone(io, found, "tool-use");
  if (told === "stopped") {
    // Learned during the arming wait, by the heartbeat just started or another command: told now, not at the next call.
    return keepPresent(io, found);
  }
  return { exit: told === "told" ? HOOK_TELLS_AGENT : ended, stop: "none" };
}

/**
 * `politburo hook prompt-submit`: run when a person submits a prompt. It
 * tells the agent its listener is gone, as the tool-use hook does, for a
 * session resumed and given a prompt it answers with no tool, which no
 * tool-use hook would tell (23 Dec 2026, #255). Claude Code adds a
 * `UserPromptSubmit` hook's standard output on exit 0 to the agent's context,
 * and exit 2 would refuse the person's prompt, so it ends with 0 whatever
 * happens and tells everything on standard output. Of the harness's input it
 * keeps the session id alone: the prompt is never kept or printed, and a claim
 * in it binds nothing. It says nothing of a stop, which the next tool call
 * tells, nor anything when the home holds no session bound to this one.
 */
async function promptSubmit(io: Io, args: readonly string[]): Promise<ExitCode> {
  const found = await findSession(io, args);
  if (found.kind !== "kept") return EXIT.ok;
  if ((await readStop(found.home, found.state)) !== undefined) return EXIT.ok;
  await tellListenerGone(io, found, "prompt-submit");
  return EXIT.ok;
}

/**
 * `politburo hook stop`, run as the agent's turn ends (29 Dec 2026, #538): it
 * holds the turn once when the position bound to this session certainly has
 * no listener, by {@link noListener}, since an idle session sees no prompt
 * hook and its mail would wait unread. It first waits, as the tool-use hook
 * does, up to {@link LISTENER_ARMING_WAIT_MS} for a listener the agent may
 * just have armed to write its promise. It answers Claude Code's way,
 * a block decision on standard output with exit 0, whose reason the agent is
 * given; it makes no call to the server. It holds only a stop the harness
 * marks `stop_hook_active: false`, so a held turn, a key left out and a key of
 * another type all let the turn end, and a session that cannot listen never
 * loops. It says nothing for a session bound to no position, one kept told to
 * stop (a replaced session, a retired position, a closed workspace), one with
 * no charter that reads, a listener file that does not read, a subagent, and
 * a fault.
 */
async function stopHook(io: Io, args: readonly string[]): Promise<ExitCode> {
  const found = await findSession(io, args);
  if (found.kind !== "kept") return EXIT.ok;
  const { home, state, input } = found;
  if (input.firstStop !== true || input.subagent === true) return EXIT.ok;
  if (input.session === undefined || (await readBinding(home, state)) !== input.session) return EXIT.ok;
  if (await toldOrHandedOver(home, state)) return EXIT.ok;
  if (!(await readCharters(home, state)).ok) return EXIT.ok;
  if (!(await noListener(io, found))) return EXIT.ok;
  if ((await listenerWhileStopping(io, found)) !== "none") return EXIT.ok;
  // Read again after the wait, as the tool-use hook does after its own: a heartbeat or another command may have
  // kept a stop meanwhile, the position may have reported in again in this home, or another session may have
  // taken the binding, and none of them is to be told to arm this listener.
  if (await toldOrHandedOver(home, state)) return EXIT.ok;
  const current = await readStateAt(home, state);
  if (!current.ok || current.value.server !== state.server || current.value.generation !== state.generation) {
    return EXIT.ok;
  }
  if ((await readBinding(home, state)) !== input.session) return EXIT.ok;
  io.stdout(`${JSON.stringify({ decision: "block", reason: stopHeldReason(io.cli, state) })}\n`);
  return EXIT.ok;
}

/**
 * Whether the session was told to stop or ran `hand-over`, after which the
 * standing instructions forbid arming its listener. A hand-over whose answer
 * was lost keeps no stop, so the mark `hand-over` keeps before it sends is
 * read too.
 */
async function toldOrHandedOver(home: string, state: SessionState): Promise<boolean> {
  return (await readStop(home, state)) !== undefined || (await handOverSent(home, state));
}

/**
 * Whether the position certainly has no listener: no file kept for this
 * session, one that said it ended, or one on this machine whose process the
 * operating system says is gone. A file that does not read may be a running
 * listener's, written by another version of the CLI, so it is not held for.
 * Nor is a listener judged by its promise elsewhere (one whose process runs,
 * on another machine, or on a machine with no name), since a listener woken
 * from sleep writes again only once its receive ends; the tool-use and prompt
 * hooks tell of it once the lapse is confirmed.
 */
async function noListener(io: Pick<Io, "machine">, { home, state }: FoundKept): Promise<boolean> {
  const kept = await readListenerKept(home, state);
  if (kept.kind !== "kept") return kept.kind === "none";
  const { listener } = kept;
  if (listener.state === "ended") return true;
  return (
    listener.machine !== "" &&
    listener.machine === io.machine.name &&
    io.machine.running(listener.process) === "not_running"
  );
}

/**
 * Waits, up to {@link LISTENER_ARMING_WAIT_MS} by the clock, for a listener
 * to be kept: `listen` armed just before the turn ends writes its promise
 * only once Node has started. A clock that jumps during it, back or forward by
 * a whole wait, ends it as `jumped`, which holds nothing, as in
 * {@link armedWhileWaiting}.
 */
async function listenerWhileStopping(io: Io, found: FoundKept): Promise<"armed" | "none" | "jumped"> {
  const from = io.now();
  let last = from;
  for (;;) {
    await io.sleep(LISTENER_ARMING_LOOK_MS);
    if (!(await noListener(io, found))) return "armed";
    const at = io.now();
    if (at < last || at - last >= LISTENER_ARMING_WAIT_MS) return "jumped";
    if (at - from >= LISTENER_ARMING_WAIT_MS) return "none";
    last = at;
  }
}

/** What the stop hook tells an agent whose turn it holds: one short paragraph, with the command to run. */
function stopHeldReason(cli: string, named: NamedPosition): string {
  return `politburo: no listener runs for position ${positionName(named)}, so its mail would wait unread while this session is idle. Before ending the turn, run \`${listenerCommand(cli, named.position)}\` under the Monitor tool, as the standing instructions say, once you have read and acked each notice enrol or join listed that is not acked yet; if this session cannot listen, end the turn and say why.`;
}

/**
 * Whether a listener for the position's session runs on this machine with its
 * promise holding: its file says it listens, it ran on this machine, its time
 * has not passed and the operating system lists its process. Running here
 * means listed, not read: a listener whose session's process ended, after a
 * resume or a restart, is listed still, with nobody reading what it prints,
 * until its own process ends. Its callers read it two ways. The session
 * start of the session bound to the position, after a compaction, the one
 * start a monitor was seen to live through, is told its listener is armed
 * already instead of to arm a second (25 Dec 2026, #348); every other start
 * of that session is told to arm it as before. Everywhere else it means a
 * session at work, whose place a new listener would take, which may be the
 * caller's own or another's: a report-in run again by `enrol` or `join`, or
 * `join --again`, binds nothing without `--take-from-session-at-work`;
 * `status`, and a start, for a position not bound to the session asking,
 * print the at-work paragraph; and a cleared start is offered no position
 * back (25 Dec 2026, #380 reopened). Explicit commands use listenerHere
 * to recognise their own run without rebinding (#736). A listener that ended, lapsed, ran
 * elsewhere or whose process is gone runs for none of them.
 */
export async function listenerRuns(
  io: Pick<Io, "machine" | "now">,
  home: string,
  state: SessionState,
): Promise<boolean> {
  return (await runningListener(io, home, state)) !== undefined;
}

async function runningListener(
  io: Pick<Io, "machine" | "now">,
  home: string,
  state: SessionState,
): Promise<KeptListener | undefined> {
  const listener = await readListener(home, state);
  return listener !== undefined &&
    listener.state === "listening" &&
    listener.machine !== "" &&
    listener.machine === io.machine.name &&
    io.now() <= listener.until &&
    io.machine.running(listener.process) === "running"
    ? listener
    : undefined;
}

// Only explicit commands recognise a returning conversation. Hooks still
// count every live listener, including during a cleared start.
export async function listenerHere(
  io: Pick<Io, "machine" | "now" | "env">,
  home: string,
  state: SessionState,
): Promise<{ readonly own: number | undefined } | undefined> {
  const listener = await runningListener(io, home, state);
  if (!listener) return undefined;
  return { own: sameConversation(listener, io.env) ? listener.process : undefined };
}

/**
 * What a hook makes of a kept listener (23 Dec 2026, #255). On the machine it
 * ran on, the operating system answers: one that did not say it ended and
 * whose process does not exist is `gone`, and so is one that said it ended
 * once its time to be armed again has passed, since its end is certain. One
 * whose process exists (a machine woken from sleep, a listener that hangs, or
 * another program that took its id) or that ran on another machine is judged
 * by its promise alone: `lapsed` once the time it promised has passed, to be
 * told only after a second look. A file that names no machine, kept where the
 * operating system gives this one no name, is judged by its promise too.
 */
function judgeListener(io: Io, listener: KeptListener, now: number): "gone" | "lapsed" | "none" {
  if (listener.machine !== "" && listener.machine === io.machine.name) {
    if (listener.state === "ended") return now > listener.until ? "gone" : "none";
    if (io.machine.running(listener.process) === "not_running") return "gone";
  }
  return now > listener.until ? "lapsed" : "none";
}

/**
 * Tells the agent its listener is gone, when the listener kept a promise to
 * write again for this session and the time has passed (23 Dec 2026, #255): a
 * listener killed without a word, by a harness that restarted or a machine
 * that slept, left an agent working with no mail coming. Only a session bound
 * to the position is told, and only of its own position, so a session of a
 * shared home hears nothing of another's listener; one with no charter that
 * reads is left to the line that says so, and a subagent's tool call is
 * passed over, since exit 2 shows its line to the subagent alone, which arms
 * no listener for its parent, and telling it would quiet the parent's hooks
 * for ten minutes. After a tool call it is told on standard error with exit 2,
 * since only that reaches the agent there, and at a prompt on standard output.
 *
 * A listener {@link judgeListener} finds `gone` is told at the first look,
 * and again every ten minutes; after a tool call, which may be the very call
 * that armed a new one, the hook first waits up to
 * {@link LISTENER_ARMING_WAIT_MS} for a new one to write, and tells nothing
 * if one does. The wait comes before the claim, so a hook ended during it
 * leaves none behind to quiet the hooks after it, and a stop learned during
 * it is told in place of the listener's end; after it the session's state and
 * binding are read again, and a position reported in again in the home or a
 * binding taken meanwhile tells nothing. A tool call tells a gone listener
 * only once it has made that wait, though the ten minutes since a telling end
 * between its readings of the clock. A lapsed promise is first only seen, and
 * told once a later hook finds the same one, unchanged,
 * {@link listenerConfirmMs} or more after, a minute and a half but for a
 * running listener that promised to write within longer: a listener the
 * agent has just armed has not yet written its own, and the old one it
 * replaces is lapsed, so telling at once would tell an agent that had just
 * done what the line asks, and a listener woken from sleep writes again only
 * once its held receive ends. After a tool call, a sighting {@link LISTENER_SEEN_LAPSE_MS} or more
 * old, that much more for a listener confirmed in longer, or a telling that long past its own ten minutes, is seen afresh, as
 * after a machine's sleep, and the time of the first look is kept beside the
 * new one; a prompt comes before the agent arms anything in its turn, so it
 * judges by the first look at the same promise however old, whatever tool
 * calls came between, and a session prompted seldom is still told. When the
 * look a hook judges by, the latest after a tool call and the first at a
 * prompt, is a sighting from the clock's future, the hook sees the promise
 * afresh. Then it is told
 * again every ten minutes while the listener stays gone, whichever hook told it, and what was seen or told is
 * taken away once a listener keeps its promise again. It decides under a
 * claim, so two hooks at once tell once. What it saw or told that cannot be
 * kept is told at once, and again at the next hook, with a line that says so
 * after a tool call, but for a tool call's look at a promise already sighted,
 * kept when the sighting is younger than {@link listenerConfirmMs} and the
 * claim has been taken, which tells nothing when it cannot be kept, as the
 * hook had decided. A listener from a CLI before #255 keeps no file, so its
 * end is never told.
 */
async function tellListenerGone(
  io: Io,
  found: FoundKept,
  hook: "tool-use" | "prompt-submit",
): Promise<"told" | "stopped" | "none"> {
  // After a tool call only standard error with exit 2 reaches the agent; at a prompt, standard output does,
  // and joins the conversation at every prompt, so a prompt's hook prints its one line and nothing else.
  const tell = hook === "tool-use" ? io.stderr : io.stdout;
  const note = hook === "tool-use" ? io.stdout : (): void => {};
  const { home, state, input } = found;
  const { session } = input;
  if (input.subagent === true) return "none";
  if (session === undefined || (await readBinding(home, state)) !== session) return "none";
  if (!(await readCharters(home, state)).ok) return "none";
  const first = await readListener(home, state);
  const judgedFirst = first === undefined ? "none" : judgeListener(io, first, io.now());
  // A listener that keeps its promise, with nothing kept of an end seen or told to take away, needs no claim.
  if (judgedFirst === "none" && (await readListenerTold(home, state)) === undefined) return "none";
  // A tool call may be the one that armed a new listener, which has not yet written. The wait comes before the
  // claim, so a hook ended during it leaves no claim to quiet the hooks after it; one told within ten minutes
  // tells nothing whatever the wait finds, so it is not made, and a tool call tells a gone listener only after it.
  let madeWait = false;
  if (
    hook === "tool-use" &&
    first !== undefined &&
    judgedFirst === "gone" &&
    !(await toldRecently(home, state, first, io.now()))
  ) {
    const waited = await armedWhileWaiting(io, found, first);
    // Read on every way out of the wait: the heartbeat this hook started, or another command, may have learned a
    // stop meanwhile, which is the word to give, and a listener stopped takes its own file away, which the wait
    // reads as armed.
    if ((await readStop(home, state)) !== undefined) return "stopped";
    // A clock that jumped leaves the wait unjudged, so the next hook decides.
    if (waited !== "not_armed") return "none";
    // The position reported in again in this home during the wait, which keeps a binding of another generation:
    // the binding read below would be the replaced session's.
    const current = await readStateAt(home, state);
    if (!current.ok || current.value.server !== state.server || current.value.generation !== state.generation) {
      return "none";
    }
    // A session that took the binding during the wait is told at its own calls, not this one's.
    if ((await readBinding(home, state)) !== session) return "none";
    madeWait = true;
  }
  const claimed = await tryKeeping(() =>
    withFileClaim({
      claim: listenerToldClaimFile(home, state),
      now: io.now(),
      interval: LISTENER_CONFIRM_MS,
      link,
      decide: async (): Promise<ToldDecision> => {
        // The clock is read once the claim is held, so a sighting another hook kept while this one waited for the
        // claim is never later than it, and is not taken for one long ago.
        const now = io.now();
        // Read again under the claim: another hook may have seen or told it since, and the listener may have ended.
        const listener = await readListener(home, state);
        // Read before the machine is asked whether the listener runs, the one step after this read a test can act
        // at, so a test can refuse the write of a look after the record was read.
        const told = await readListenerTold(home, state);
        const judged = listener === undefined ? "none" : judgeListener(io, listener, now);
        if (listener === undefined || judged === "none") {
          // Taken away under the claim, so a record another hook has just kept of an end is never lost.
          const tidied = await tryKeeping(() => removeListenerTold(home, state));
          return tidied.kind === "kept" ? { kind: "none" } : { kind: "untidy", reason: tidied.reason };
        }
        const same = told !== undefined && told.id === listener.id && told.until === listener.until;
        // A time kept from the future, after the clock went back, counts as long ago.
        const since = same && now >= told.at ? now - told.at : Number.POSITIVE_INFINITY;
        if (judged === "gone") {
          // Ten minutes since it was told may end between the reading that skipped the wait and this one: a tool
          // call that made no wait tells nothing, and the next one waits. A listener that wrote since the wait was
          // armed and has ended, so it is told.
          if (hook === "tool-use" && !madeWait) return { kind: "none" };
          // Its end is certain, so it is told at the first look, and again only every ten minutes.
          if (same && told.kind === "told" && since < LISTENER_TELL_AGAIN_MS) return { kind: "none" };
          await keepListenerTold({ home, session: state, kind: "told", listener, at: now });
          return { kind: "tell" };
        }
        // After a tool call, a record kept so long ago that no hook ran between, as across a machine's sleep or a
        // session resumed hours later, is no look at a listener that may just have been armed: it is seen afresh,
        // with the time of the first look kept beside it. A prompt comes before the session arms anything in its
        // turn, and a listener that wrote since has a record of another promise, so there the first look at the
        // same one counts however old, and a person who prompts seldom is still told, whatever tool calls made
        // between. The look a hook judges by, kept from the clock's future, is no look at all.
        const look = same ? lookJudged({ hook, told, listener, now }) : undefined;
        if (look === undefined) {
          const first = same ? firstLook(told, now) : undefined;
          await keepListenerTold({
            home,
            session: state,
            kind: "seen",
            listener,
            at: now,
            ...(first === undefined ? {} : { first }),
          });
          return { kind: "none" };
        }
        if (now - look.at < (look.kind === "seen" ? listenerConfirmMs(listener) : LISTENER_TELL_AGAIN_MS)) {
          // The call that arms a listener may be this one, which keeps no sighting of its own: it keeps the time
          // of its look for the prompt's hold-back alone, leaving the first look and the sighting as they were. The
          // hook has decided to tell nothing, so a look it cannot keep, as when the disk fills after the claim
          // was taken, tells nothing either.
          if (hook === "tool-use" && look.kind === "seen" && told !== undefined) {
            await tryKeeping(() =>
              keepListenerTold({
                home,
                session: state,
                kind: "seen",
                listener,
                at: told.at,
                ...(told.first === undefined ? {} : { first: told.first }),
                looked: now,
              }),
            );
          }
          return { kind: "none" };
        }
        // A prompt just after a tool call's look may come before the listener that call armed has written: it
        // holds back, keeping nothing, until the bound has passed since the latest look, the sighting or a tool
        // call's look since. A look from the clock's future is no look, and holds nothing back.
        if (hook === "prompt-submit" && told !== undefined && holdsBack(told, now)) {
          return { kind: "none" };
        }
        // Kept before it is told, so a hook just after tells nothing more.
        await keepListenerTold({ home, session: state, kind: "told", listener, at: now });
        return { kind: "tell" };
      },
    }),
  );
  if (claimed.kind === "kept") {
    if (claimed.value.kind === "held") return "none";
    const { decision } = claimed.value;
    if (decision.kind === "tell") return tellGone();
    if (decision.kind === "untidy") {
      note(`politburo: when the listener's end was told could not be taken away (${kindText(decision.reason)}).\n`);
    }
    return "none";
  }
  // A claim the file system refused leaves a listener that keeps its promise to the next hook to tidy, and a gone
  // one no wait was made for to the next tool call, as under the claim.
  if (judgedFirst === "gone" && hook === "tool-use" && !madeWait) return "none";
  if (judgedFirst === "none") {
    note(`politburo: when the listener's end was told could not be taken away (${kindText(claimed.reason)}).\n`);
    return "none";
  }
  const told = tellGone();
  note(
    `politburo: when the listener's end was told could not be kept (${kindText(claimed.reason)}), so it is told again at the next tool call.\n`,
  );
  return told;

  function tellGone(): "told" {
    const command = listenerCommand(io.cli, state.position);
    tell(
      hook === "tool-use"
        ? `politburo: this session's listener for position ${positionName(state)} has stopped, or has not been heard from when it said it would be: it may have ended without a word. Arm it again: run \`${command}\` under the Monitor tool.\n`
        : `politburo: your listener stopped. Run \`${command}\` under Monitor.\n`,
    );
    return "told";
  }
}

/**
 * The look at a lapsed promise a hook judges by, or none when it sees the
 * promise afresh. After a tool call that is the latest look, unless it is from
 * before a break in the hooks: a sighting {@link LISTENER_SEEN_LAPSE_MS} or more
 * ago, or that much more for a listener confirmed in longer than the least,
 * or a telling that long past the ten minutes after which it is told
 * again. At a prompt it is the first look, which a tool call's fresh look keeps,
 * however old, or the latest when none is kept. When the look a hook judges by
 * is a sighting from the clock's future, after the clock went back, it is none,
 * and the hook sees the promise afresh: after a tool call that is the latest
 * look, and at a prompt the first, so a prompt whose latest look is in the
 * future and whose first is not judges by the first. A telling kept from the
 * future is told again at once, as one long ago.
 */
function lookJudged(given: {
  readonly hook: "tool-use" | "prompt-submit";
  readonly told: ListenerTold;
  readonly listener: KeptListener;
  readonly now: number;
}): { readonly kind: ListenerTold["kind"]; readonly at: number } | undefined {
  const { hook, told, listener, now } = given;
  const at = hook === "tool-use" ? told.at : (told.first ?? told.at);
  if (now < at) return told.kind === "seen" ? undefined : { kind: "told", at: Number.NEGATIVE_INFINITY };
  if (hook === "tool-use") {
    // A sighting lapses later by as much as its confirmation is longer than the least, so a call has the same
    // time after the confirmation to tell in: with a fixed lapse, a five-minute listener's calls 300 to 344
    // seconds apart each came too early or saw the sighting afresh, and were never told.
    const lapse =
      told.kind === "seen"
        ? listenerConfirmMs(listener) - LISTENER_CONFIRM_MS + LISTENER_SEEN_LAPSE_MS
        : LISTENER_TELL_AGAIN_MS + LISTENER_SEEN_LAPSE_MS;
    if (now - at >= lapse) return undefined;
  }
  return { kind: told.kind, at };
}

/** Whether a prompt is inside the hold-back after the latest look at the promise, a sighting or a tool call's look. */
function holdsBack(told: ListenerTold, now: number): boolean {
  return [told.at, told.looked].some((at) => at !== undefined && at <= now && now - at < LISTENER_PROMPT_SETTLE_MS);
}

/** The time of the first look at a promise seen afresh, when one was kept and is not from the clock's future. */
function firstLook(told: ListenerTold, now: number): number | undefined {
  const at = told.first ?? told.at;
  return at <= now ? at : undefined;
}

/** What a hook decides under the claim: to tell the agent, nothing, or nothing with the told record left behind. */
type ToldDecision =
  | { readonly kind: "tell" }
  | { readonly kind: "none" }
  | { readonly kind: "untidy"; readonly reason: string };

/** Whether this listener's end was told by a hook within the last ten minutes, which tells it no more until then. */
async function toldRecently(
  home: string,
  state: FoundKept["state"],
  listener: KeptListener,
  now: number,
): Promise<boolean> {
  const told = await readListenerTold(home, state);
  if (told === undefined || told.kind !== "told" || told.id !== listener.id || told.until !== listener.until) {
    return false;
  }
  // A time kept from the future, after the clock went back, counts as long ago, as under the claim.
  return now >= told.at && now - told.at < LISTENER_TELL_AGAIN_MS;
}

/**
 * Waits, up to {@link LISTENER_ARMING_WAIT_MS} by the clock, for the
 * listener's file to hold anything but the gone listener the hook found: a
 * new listener's promise, or no file once a stop took it away. The wait is
 * bounded by time, not by a count of looks, so a slow machine waits no longer.
 * A clock that jumps during it, back by any amount or forward by a whole
 * wait, ends it as `jumped`, which tells nothing: a step back would otherwise
 * stretch the wait past the hook's own timeout, and either jump would tell an
 * agent that may just have armed a listener to arm a second.
 */
async function armedWhileWaiting(
  io: Io,
  found: FoundKept,
  gone: KeptListener,
): Promise<"armed" | "not_armed" | "jumped"> {
  const from = io.now();
  let last = from;
  for (;;) {
    const listener = await readListener(found.home, found.state);
    if (
      listener === undefined ||
      listener.id !== gone.id ||
      listener.until !== gone.until ||
      judgeListener(io, listener, io.now()) !== "gone"
    ) {
      return "armed";
    }
    const at = io.now();
    // A step back by any amount, or forward by a whole wait, is the clock moving, not time passing, as in the wait
    // for the told list; read against the last reading, since a step back that leaves the clock past the start
    // lengthens the wait too.
    if (at < last || at - last >= LISTENER_ARMING_WAIT_MS) return "jumped";
    if (at - from >= LISTENER_ARMING_WAIT_MS) return "not_armed";
    last = at;
    await io.sleep(LISTENER_ARMING_LOOK_MS);
  }
}

async function keepHeartbeat(io: Io, found: FoundKept): Promise<ExitCode> {
  const { home, state } = found;
  const now = io.now();
  // Decided under the claim, so a hook run at the same moment does not decide too.
  const claimed = await tryKeeping(() =>
    withHeartbeatClaim({
      home,
      session: state,
      now,
      interval: HEARTBEAT_INTERVAL,
      link,
      decide: async (): Promise<"start" | "none"> => {
        const started = await readHeartbeatStarted(home, state);
        // A time kept from the future, after the clock went back, counts as due rather than holding heartbeats off.
        if (started !== undefined && now >= started && now - started < HEARTBEAT_INTERVAL) {
          // The CLI started inside the minute, so the shell found no window for the state as it is now,
          // as after a listener kept its cursor: kept again, the shell skips the rest of the minute.
          await keepHeartbeatWindow({ home, session: state, startedAt: started, interval: HEARTBEAT_INTERVAL });
          return "none";
        }
        // The time is kept before the start, so tool calls in the same minute start no second one.
        await keepHeartbeatStarted({ home, session: state, startedAt: now, interval: HEARTBEAT_INTERVAL });
        return "start";
      },
    }),
  );
  if (claimed.kind === "not_kept") {
    // Without the time kept, every tool call would start one: none is started.
    io.stdout(
      `politburo: no heartbeat was sent: its claim, or when it was sent, could not be kept (${kindText(claimed.reason)}).\n`,
    );
    return EXIT.ok;
  }
  const { value } = claimed;
  if (value.kind === "held" || value.decision === "none") return EXIT.ok;
  if (io.startDetached(["heartbeat", "--position", state.position]) === "not_started") {
    io.stdout("politburo: no heartbeat was sent: its process could not be started.\n");
  }
  return EXIT.ok;
}

/** Keeps something on disk: `kept`, or why not, as the error's code, never its message, which holds the path. */
async function tryKeeping<T>(
  keep: () => Promise<T>,
): Promise<{ readonly kind: "kept"; readonly value: T } | { readonly kind: "not_kept"; readonly reason: string }> {
  let value: T;
  try {
    value = await keep();
  } catch (error) {
    // Only the file system's refusals are told; anything else is a bug, and ends the hook as one.
    if (!isFileSystemError(error)) throw error;
    return { kind: "not_kept", reason: errorCode(error) };
  }
  return { kind: "kept", value };
}
