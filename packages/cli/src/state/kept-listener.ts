import { createHash, randomUUID } from "node:crypto";
import { link, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isHarnessId } from "@politburo/core";
import { z } from "zod";
import { harnessFrom } from "../standing/standing.ts";
import { makesNoLinks } from "./kept-heartbeat.ts";
import {
  isAbsent,
  keepFile,
  readKeptFile,
  readKeptJson,
  readStateAt,
  type SessionState,
  workspaceFolder,
} from "./state.ts";

// What the session kit keeps beside a session's state so the tool-use hook can
// tell an agent its listener is gone (#255): `listen` keeps the time by which
// it promises to have written again, and the hook tells the agent to arm it
// once that time has passed. A listener killed with no chance to say so (a
// harness that restarts, a machine that slept) left an agent that went on
// working with no listener and no word of it. Each file names the session it
// was kept for, so nothing kept for one session is read for a later one.
// Neither holds anything secret.

/** The version of both files' shape. */
export const KEPT_LISTENER_FORMAT: 1 = 1;

/**
 * How long past the time it last promised a listener may be quiet: the
 * longest a call or a wait can run past what it said, a slow machine's start
 * of Node and a write that took its time. Past it, the listener is taken to be
 * gone.
 */
export const LISTENER_GRACE_MS = 120_000;

/**
 * How long a listener that ended may stay unarmed: it promises this past its
 * end, so the agent's ordinary arming again after a `--once` that printed
 * notices, or after a refusal, a fault or an interrupt, tells nobody. A stop
 * takes the file away, since the session must not arm the listener after one
 * (23 Dec 2026, #255), and the end of the process that started it again for a
 * proxy, which nobody asked for, promises only that it is listening, so the
 * next hook tells the session at once once its process is no longer listed,
 * and otherwise once that promise runs out (#264). A line lost on standard
 * error while it goes on listening leaves the same promise, as nobody asked for that end either, while
 * a lost notice leaves this one; with both streams in one place (`2>&1`),
 * whichever loss is met first decides (#293). It reads the file again just
 * before writing, and writes that promise only where the file holds no other
 * run's of the same session, which the next hook then goes by; that narrows the
 * window to the moment between the read and the rename, and is no lock.
 */
export const LISTENER_REARM_MS = 600_000;

/** How long the tool-use hook waits before telling an agent again that its listener is gone. */
export const LISTENER_TELL_AGAIN_MS = 600_000;

/**
 * How long a promise first seen lapsed must stay the same before a hook tells
 * the agent: a listener just armed has not yet written its first promise, and
 * one on a machine woken from sleep writes again only once its held receive,
 * whose timers stood still, ends, within the wait and the call's own time (45
 * and 30 seconds by default). Seen again unchanged this long after, the
 * promise is taken to be a listener's that is gone (23 Dec 2026, #255).
 */
export const LISTENER_CONFIRM_MS = 90_000;

/**
 * How much longer than the time it promised to write within a running
 * listener's lapsed promise must stay the same before a hook tells the agent:
 * the slack {@link LISTENER_CONFIRM_MS} leaves over the default wait and the
 * call's own time (15 of its 90 seconds). A listener asked to wait up to five
 * minutes, woken from sleep, writes again only once that wait ends, so 90
 * seconds would tell it gone while it runs (23 Dec 2026, #263). See
 * {@link listenerConfirmMs}.
 */
export const LISTENER_CONFIRM_SLACK_MS = 15_000;

/**
 * The longest {@link listenerConfirmMs} waits, whatever a listener's file
 * promised: above the longest a listener promises, five minutes' wait, the
 * call's own time and the slack, so it bounds only a file that promised more
 * than any `listen` does, which is still told eight and a half minutes after
 * it was first seen.
 */
export const LISTENER_CONFIRM_MAX_MS = 510_000;

/**
 * How long a look at a lapsed promise stands for the tool-use hook. After a
 * tool call, a sighting this old or older, or a telling this long past the ten
 * minutes after which it is told again, as after a machine's sleep or a
 * session resumed hours later, is seen afresh rather than as long confirmed,
 * so a listener armed just before is not told as gone; the time of the first
 * look is kept beside the new one. A prompt judges by that first look however
 * old, since a prompt comes before the agent arms anything in its turn. A
 * sighting lapses that much later for a listener whose promise is confirmed
 * in longer than {@link LISTENER_CONFIRM_MS}, so a tool call always has this
 * long less a minute and a half, after the confirmation, to tell it in
 * (#263, the second review of PR #277). A session whose hooks are all tool
 * calls further apart than that is never told of a promise that lapsed; one the operating system says has ended is
 * told at the first look (23 Dec 2026, #263).
 */
export const LISTENER_SEEN_LAPSE_MS = 600_000;

/**
 * How long the tool-use hook, about to tell a listener on its own machine
 * gone, waits for a new one to write first (23 Dec 2026, #255). The hook that
 * follows the very tool call that armed a listener runs while the new
 * `listen` is still starting, through `npx` too, and before it has kept any
 * promise, so telling at once would tell the agent to arm a second. It is met
 * only when the hook is about to tell, before it takes its claim, so a hook
 * ended during it holds nothing. With binding's wait for the told list
 * (`NOTE_TOLD_TOOL_USE_LIMIT_MS`, five seconds) in the same run, which only
 * sessions starting at once in one home meet, the hook comes close to the ten
 * seconds this repository's settings give it, so the two together must stay
 * under that, which the settings test holds. The prompt hook makes no such wait, since a person's prompt arms
 * nothing; it holds back instead just after any tool call's look at a lapsed
 * promise, by {@link LISTENER_PROMPT_SETTLE_MS}.
 */
export const LISTENER_ARMING_WAIT_MS = 4_000;

/**
 * How long after the latest look at a lapsed promise a prompt holds back from
 * telling it by the first look (23 Dec 2026, #273, the owners' ruling). A tool
 * call that looks at a lapsed promise, whether it sees an old sighting afresh
 * or finds one it already kept, may be the one that armed a new listener,
 * which has not yet written; a prompt a second or two after it would
 * otherwise judge by the first look and tell the agent to arm a second. The
 * bound covers a listener starting through `npx` on a slow machine: ten
 * seconds, or the tool-use hook's own arming wait if that is ever longer. A
 * prompt that holds back keeps nothing, so the first look stays as it was:
 * the next prompt that starts Node past the bound tells, and a tool call tells
 * once {@link listenerConfirmMs} has passed since the latest sighting, which
 * it judges by: a look kept alone moves only a prompt's hold-back.
 */
export const LISTENER_PROMPT_SETTLE_MS: number = Math.max(10_000, LISTENER_ARMING_WAIT_MS);

/** How often that wait reads the listener's file again. */
export const LISTENER_ARMING_LOOK_MS = 250;

/** The session a kept file belongs to. */
type Kept = {
  readonly format: typeof KEPT_LISTENER_FORMAT;
  readonly server: string;
  readonly workspace: string;
  readonly position: string;
  readonly generation: number;
};

/**
 * A listener that is running, or ended and may be armed again: `id` is its
 * run's own, so it takes away only its own file, and `until` is when it
 * promised to have written again, by the CLI's clock. `machine` and `process`
 * name the machine it ran on and its process there, so a hook on the same
 * machine can ask the operating system whether it still runs, and `state`
 * says whether it said it ended (23 Dec 2026, #255).
 */
export type KeptListener = Kept & {
  readonly id: string;
  readonly until: number;
  readonly machine: string;
  readonly process: number;
  readonly state: "listening" | "ended";
  /**
   * The time it promised to write again within, before the grace: the wait
   * and the call's own time for a receive. It is kept only for a running
   * listener whose promise is confirmed in longer than
   * {@link LISTENER_CONFIRM_MS}, so a listener with the default wait keeps a
   * file that the hooks of a CLI before #263, whose schema is strict, still
   * read, but for the five-minute wait of an outage (#222), whose promise
   * keeps it: such hooks, those of 0.7.0, read no listener while that
   * promise is the one kept. One that keeps none, from such a CLI too, is confirmed in
   * {@link LISTENER_CONFIRM_MS}.
   */
  readonly within?: number;
};

/**
 * What the hooks have made of one lapsed promise, the listener's `id` and
 * `until`: first `seen` lapsed at `at`, and `told` to the agent at `at` once
 * seen unchanged for {@link listenerConfirmMs}. A promise that changed is
 * another, and seen afresh. A sighting a tool call made afresh of a look
 * {@link LISTENER_SEEN_LAPSE_MS} old, or eight and a half minutes past the
 * confirmation for a listener confirmed in longer, keeps that look's time as `first`, which
 * a prompt judges by once {@link LISTENER_PROMPT_SETTLE_MS} has passed since
 * the tool call's latest look, so that look takes nothing from a prompt but
 * those few seconds. A tool call that finds the promise already sighted and
 * tells nothing keeps the time of its look as `looked`, for that hold-back
 * alone (23 Dec 2026, #273, the owners' ruling): the call that arms a listener
 * may be such a one, and keeps no sighting of its own.
 */
export type ListenerTold = Kept & {
  readonly kind: "seen" | "told";
  readonly id: string;
  readonly until: number;
  readonly at: number;
  readonly first?: number;
  readonly looked?: number;
};

const kept = {
  format: z.literal(KEPT_LISTENER_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
};

// Released readers reject extra keys. Keep the random run id, with a
// run-specific fingerprint only when the harness supplies a valid id.
// This is a local comparison, never a credential or a server claim.
type Environment = Parameters<typeof harnessFrom>[0];

function taggedRun(run: string, env: Environment): string | undefined {
  const harness = harnessFrom(env);
  if (!harness || !isHarnessId(harness.id)) return undefined;
  const tag = createHash("sha256")
    .update(JSON.stringify([run, harness.variable, harness.id]))
    .digest("hex");
  return `${run}:${tag}`;
}

export function listenerId(env: Environment): string {
  const run = randomUUID();
  return taggedRun(run, env) ?? run;
}

export function sameConversation(listener: KeptListener, env: Environment): boolean {
  const separator = listener.id.indexOf(":");
  return separator > 0 && listener.id === taggedRun(listener.id.slice(0, separator), env);
}

const listenerSchema: z.ZodType<KeptListener> = z.strictObject({
  ...kept,
  id: z.string().min(1),
  until: z.int(),
  // Empty where the operating system gives the machine no name: such a file names no machine, so its promise alone decides.
  machine: z.string(),
  process: z.int().min(1),
  state: z.enum(["listening", "ended"]),
  within: z.int().min(0).exactOptional(),
});
const toldSchema: z.ZodType<ListenerTold> = z.strictObject({
  ...kept,
  kind: z.enum(["seen", "told"]),
  id: z.string().min(1),
  until: z.int(),
  at: z.int(),
  first: z.int().exactOptional(),
  looked: z.int().exactOptional(),
});

type At = Pick<SessionState, "workspace" | "position">;
type Session = Pick<SessionState, "server" | "workspace" | "position" | "generation">;

/**
 * The file of a listener's promise, beside the state: `<position>.listener.json`.
 * A position id holds no dot, so `findState` passes over it.
 */
export function listenerFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.listener.json`);
}

/** The file of what the hooks made of a lapsed promise, beside the state: `<position>.listener-told.json`. */
export function listenerToldFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.listener-told.json`);
}

/** The claim a hook holds while it decides whether to tell a listener's end, beside the state: `<position>.listener-told.claim`. */
export function listenerToldClaimFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.listener-told.claim`);
}

/**
 * How long a lapsed promise of this listener must stay the same before a hook
 * tells the agent it is gone: {@link LISTENER_CONFIRM_MS}, or, for a running
 * listener that promised to write within longer than the default, the time
 * it promised and {@link LISTENER_CONFIRM_SLACK_MS}, since a listener woken
 * from sleep writes again only once its wait ends (23 Dec 2026, #263). A
 * listener that said it ended waits for no receive, so its promise is
 * confirmed in the least time whatever it promised.
 */
export function listenerConfirmMs(listener: Pick<KeptListener, "state" | "within">): number {
  if (listener.state === "ended" || listener.within === undefined) return LISTENER_CONFIRM_MS;
  return Math.min(LISTENER_CONFIRM_MAX_MS, Math.max(LISTENER_CONFIRM_MS, listener.within + LISTENER_CONFIRM_SLACK_MS));
}

/** The listener kept for this session, if any: one absent, unreadable or kept for another session is none. */
export async function readListener(home: string, session: Session): Promise<KeptListener | undefined> {
  const read = await readKeptJson(listenerFile(home, session), listenerSchema);
  return read !== undefined && sameSession(read, session) ? read : undefined;
}

/**
 * What the home keeps of this session's listener, telling no file apart from
 * one that does not read: `none` when no file is kept or the one kept is
 * another session's, such as an earlier generation's, and `unreadable` when a
 * file is there that cannot be read or that the schema refuses, as one a
 * different version of the CLI wrote may be, which may be a running
 * listener's (#538).
 */
export async function readListenerKept(
  home: string,
  session: Session,
): Promise<{ readonly kind: "none" | "unreadable" } | { readonly kind: "kept"; readonly listener: KeptListener }> {
  const read = await readKeptFile(listenerFile(home, session), listenerSchema);
  if (read.kind !== "kept") return read;
  return sameSession(read.value, session) ? { kind: "kept", listener: read.value } : { kind: "none" };
}

/**
 * Keeps a listener's promise to write again by `until`, in place of any kept,
 * only while the session's state is still this session's, and never over one
 * kept for a later generation of the position. A state gone, unreadable or
 * another session's means the home was cleared or the position taken again:
 * a promise kept then would make the folders again, and wake the hooks in a
 * home a person cleared, or tell the later session of a listener not its own.
 * A listener left running after its position was taken again would otherwise
 * also take the later session's promise away, and the later session would not
 * be told when its own listener went. Like a cursor's, the checks narrow the
 * window to the moment between reading and renaming, and are no lock.
 *
 * With `others: "kept"`, it also leaves a promise another run of this session
 * kept. A run whose starter ended before it listened writes so (#264): the
 * file it finds is then no promise of its own, and may be a later run's, armed
 * while it loaded, whose promise it would replace with one for a process about
 * to go, and the hooks would tell the session its listener stopped while that
 * later run still listens. An earlier run's promise left in its place is told
 * when it runs out, as it was before #264.
 */
export async function keepListener(given: {
  readonly home: string;
  readonly session: Session;
  readonly id: string;
  readonly others: "replaced" | "kept";
  readonly until: number;
  readonly machine: string;
  readonly process: number;
  readonly state: KeptListener["state"];
  readonly within: number;
}): Promise<void> {
  const { home, session, id, others, until, machine, process, state, within } = given;
  const current = await readStateAt(home, session);
  if (!current.ok || current.value.server !== session.server || current.value.generation !== session.generation) {
    return;
  }
  const file = listenerFile(home, session);
  const before = await readKeptJson(file, listenerSchema);
  if (before !== undefined && laterOfSamePosition(before, session)) return;
  if (others === "kept" && before !== undefined && sameSession(before, session) && before.id !== id) return;
  const value: KeptListener = {
    ...keptOf(session),
    id,
    until,
    machine,
    process,
    state,
    ...(listenerConfirmMs({ state, within }) > LISTENER_CONFIRM_MS ? { within } : {}),
  };
  if (!listenerSchema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({ home, workspace: session.workspace, file, text: `${JSON.stringify(value, null, 2)}\n` });
}

/**
 * Takes away the listener's file if it is still this run's own, after a stop.
 * A file another run kept, or one that cannot be read, is left: it is that
 * run's to take away, and one that does not read tells no one.
 *
 * A later run, armed as this one stops, keeps its file with no claim, so a
 * file read as this run's and then taken away by name could be the later
 * run's first promise, written between the two, and its end would never be
 * told (23 Dec 2026, #263). So the file is first read where it is, and one
 * that is not this run's is left there, as a replaced session's listener
 * stopping after the next one wrote meets every time; one that is this run's
 * is then moved aside, and the file read there is the one taken away. One that is not this run's is linked back,
 * unless a later write has taken its place, which is newer still; where the
 * file system makes no links it is renamed back, which a write in that moment
 * would lose, as two hooks there may both decide, and so is one whose link
 * fails for any other reason, before the failure is thrown. A hook in that
 * moment finds no listener and tells nothing, and one that tidies under its
 * claim takes away what was kept of that run's lapsed promise, which is then
 * seen afresh: a notice later by one confirmation's time, at most, in a
 * window as short as a rename, met only when another run wrote between the
 * first read and the move. `afterLook`, `afterRead`, `move` and `link` are for
 * tests alone: steps run once the file has been read where it is and once it
 * has been read aside, the rename that moves it aside and the link that puts
 * it back.
 */
export async function removeListener(given: {
  readonly home: string;
  readonly session: Session;
  readonly id: string;
  readonly afterLook?: () => Promise<void>;
  readonly afterRead?: () => Promise<void>;
  readonly move?: (from: string, to: string) => Promise<void>;
  readonly link?: (existing: string, name: string) => Promise<void>;
}): Promise<void> {
  const { home, session, id, afterLook, afterRead } = given;
  const file = listenerFile(home, session);
  const ours = (read: KeptListener | undefined): boolean =>
    read !== undefined && sameSession(read, session) && read.id === id;
  if (!ours(await readKeptJson(file, listenerSchema))) return;
  await afterLook?.();
  const aside = `${file}.${randomUUID()}.removing`;
  try {
    await (given.move ?? rename)(file, aside);
  } catch (error) {
    if (isAbsent(error)) return;
    throw error;
  }
  const read = await readKeptJson(aside, listenerSchema);
  await afterRead?.();
  if (ours(read)) {
    await rm(aside, { force: true });
    return;
  }
  try {
    await (given.link ?? link)(aside, file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      await rm(aside, { force: true });
      return;
    }
    // Put back what the link could not: a file left aside would never be read again, and the run that kept it
    // would never be told gone.
    await rename(aside, file);
    if (makesNoLinks(error)) return;
    throw error;
  }
  await rm(aside, { force: true });
}

/** What the hooks made, for this session, of a lapsed promise. */
export async function readListenerTold(home: string, session: Session): Promise<ListenerTold | undefined> {
  const read = await readKeptJson(listenerToldFile(home, session), toldSchema);
  return read !== undefined && sameSession(read, session) ? read : undefined;
}

/** Keeps what the hooks made of the lapsed promise of the listener given, in place of any kept. */
export async function keepListenerTold(given: {
  readonly home: string;
  readonly session: Session;
  readonly kind: ListenerTold["kind"];
  readonly listener: Pick<KeptListener, "id" | "until">;
  readonly at: number;
  readonly first?: number;
  readonly looked?: number;
}): Promise<void> {
  const { home, session, kind, listener, at, first, looked } = given;
  const value: ListenerTold = {
    ...keptOf(session),
    kind,
    id: listener.id,
    until: listener.until,
    at,
    ...(first === undefined ? {} : { first }),
    ...(looked === undefined ? {} : { looked }),
  };
  if (!toldSchema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({
    home,
    workspace: session.workspace,
    file: listenerToldFile(home, session),
    text: `${JSON.stringify(value, null, 2)}\n`,
  });
}

/**
 * Takes away the file of what the hooks made of a lapsed promise, if there is
 * one and it is not a later session's: the hook does so under its claim when
 * it finds the listener keeping its promise, or no listener kept, so the file
 * goes away on its own once a listener runs again. A record kept for a later
 * generation of the position, by its own hooks while a hook of this one that
 * read the state before the position was reported in again decided, is left
 * (23 Dec 2026, #263), as `keepListener` leaves a later generation's
 * promise: taking it away would tell the later session's agent of its
 * listener's end again early. One that does not read, or is an earlier
 * session's, is no one's to keep. Every writer of the file holds the claim,
 * where the file system makes links, so nothing is written between the read
 * and the removal.
 */
export async function removeListenerTold(home: string, session: Session): Promise<void> {
  const file = listenerToldFile(home, session);
  const read = await readKeptJson(file, toldSchema);
  if (read !== undefined && laterOfSamePosition(read, session)) return;
  await rm(file, { force: true });
}

function keptOf(session: Session): Kept {
  return {
    format: KEPT_LISTENER_FORMAT,
    server: session.server,
    workspace: session.workspace,
    position: session.position,
    generation: session.generation,
  };
}

function sameSession(read: Kept, session: Session): boolean {
  return (
    read.server === session.server &&
    read.workspace === session.workspace &&
    read.position === session.position &&
    read.generation === session.generation
  );
}

function laterOfSamePosition(read: Kept, session: Session): boolean {
  return (
    read.server === session.server &&
    read.workspace === session.workspace &&
    read.position === session.position &&
    read.generation > session.generation
  );
}
