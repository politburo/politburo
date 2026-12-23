import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { keepFile, readKeptJson, type SessionState, workspaceFolder } from "./state.ts";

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
 * notices, or after a refusal, a fault or an interrupt, tells nobody. Only a
 * stop takes the file away, since the session must not arm the listener after
 * one (23 Dec 2026, #255).
 */
export const LISTENER_REARM_MS = 600_000;

/** How long the tool-use hook waits before telling an agent again that its listener is gone. */
export const LISTENER_TELL_AGAIN_MS = 600_000;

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
 * promised to have written again, by the CLI's clock.
 */
export type KeptListener = Kept & { readonly id: string; readonly until: number };

/** When the tool-use hook last told the agent its listener is gone. */
export type ListenerTold = Kept & { readonly toldAt: number };

const kept = {
  format: z.literal(KEPT_LISTENER_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
};

const listenerSchema: z.ZodType<KeptListener> = z.strictObject({ ...kept, id: z.string().min(1), until: z.int() });
const toldSchema: z.ZodType<ListenerTold> = z.strictObject({ ...kept, toldAt: z.int() });

type At = Pick<SessionState, "workspace" | "position">;
type Session = Pick<SessionState, "server" | "workspace" | "position" | "generation">;

/**
 * The file of a listener's promise, beside the state: `<position>.listener.json`.
 * A position id holds no dot, so `findState` passes over it.
 */
export function listenerFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.listener.json`);
}

/** The file of when the agent was last told its listener is gone, beside the state: `<position>.listener-told.json`. */
export function listenerToldFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.listener-told.json`);
}

/** The listener kept for this session, if any: one absent, unreadable or kept for another session is none. */
export async function readListener(home: string, session: Session): Promise<KeptListener | undefined> {
  const read = await readKeptJson(listenerFile(home, session), listenerSchema);
  return read !== undefined && sameSession(read, session) ? read : undefined;
}

/**
 * Keeps a listener's promise to write again by `until`, in place of any kept,
 * but never over one kept for a later generation of the position: a listener
 * left running after its position was taken again would otherwise take the
 * later session's promise away, and the later session would not be told when
 * its own listener went. Like a cursor's, the check narrows the window to the
 * moment between reading and renaming, and is no lock.
 */
export async function keepListener(given: {
  readonly home: string;
  readonly session: Session;
  readonly id: string;
  readonly until: number;
}): Promise<void> {
  const { home, session, id, until } = given;
  const file = listenerFile(home, session);
  const before = await readKeptJson(file, listenerSchema);
  if (before !== undefined && laterOfSamePosition(before, session)) return;
  const value: KeptListener = { ...keptOf(session), id, until };
  if (!listenerSchema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({ home, workspace: session.workspace, file, text: `${JSON.stringify(value, null, 2)}\n` });
}

/**
 * Takes away the listener's file if it is still this run's own, after a stop.
 * A file another run kept, or one that cannot be read, is left: it is that
 * run's to take away, and one that does not read tells no one.
 */
export async function removeListener(home: string, session: Session, id: string): Promise<void> {
  const file = listenerFile(home, session);
  const read = await readKeptJson(file, listenerSchema);
  if (read === undefined || !sameSession(read, session) || read.id !== id) return;
  await rm(file, { force: true });
}

/** When the agent was last told, for this session, that its listener is gone. */
export async function readListenerTold(home: string, session: Session): Promise<number | undefined> {
  const read = await readKeptJson(listenerToldFile(home, session), toldSchema);
  return read !== undefined && sameSession(read, session) ? read.toldAt : undefined;
}

/** Keeps when the agent was told its listener is gone, in place of any kept. */
export async function keepListenerTold(home: string, session: Session, toldAt: number): Promise<void> {
  const value: ListenerTold = { ...keptOf(session), toldAt };
  if (!toldSchema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({
    home,
    workspace: session.workspace,
    file: listenerToldFile(home, session),
    text: `${JSON.stringify(value, null, 2)}\n`,
  });
}

/**
 * Takes away the file of when the agent was told, if there is one: the hook
 * does so whenever it finds no listener gone, so the file goes away on its own
 * once a listener runs again.
 */
export async function removeListenerTold(home: string, at: At): Promise<void> {
  await rm(listenerToldFile(home, at), { force: true });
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
