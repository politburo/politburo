import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PrintingIo } from "../io/io.ts";
import { errorCode, keepFile, readKeptJson, readStateAt, type SessionState, workspaceFolder } from "./state.ts";

// What the session kit keeps beside a session's state between hooks: when
// the tool-use hook last started a heartbeat, so it starts at most one a
// minute without waiting for any, and a stop a session command was told
// (each command that calls `keepStopTold`), so the next hook tells the agent. Each file names the
// session it was kept for, so nothing kept for one session is read for a
// later one. Neither holds anything secret.

/** The version of both files' shape. */
export const KEPT_HEARTBEAT_FORMAT: 1 = 1;

/** The session a kept file belongs to. */
type Kept = {
  readonly format: typeof KEPT_HEARTBEAT_FORMAT;
  readonly server: string;
  readonly workspace: string;
  readonly position: string;
  readonly generation: number;
};

/** When the tool-use hook last started a heartbeat for the session, by the CLI's clock. */
export type HeartbeatStarted = Kept & { readonly startedAt: number };

/** A stop a session command was answered with: a heartbeat's, or any other command's that keeps one (see {@link keepStopTold}). */
export type KeptStop = Kept & { readonly code: string };

const kept = {
  format: z.literal(KEPT_HEARTBEAT_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
};

const startedSchema: z.ZodType<HeartbeatStarted> = z.strictObject({ ...kept, startedAt: z.int() });
const stopSchema: z.ZodType<KeptStop> = z.strictObject({ ...kept, code: z.string().min(1) });

type At = Pick<SessionState, "workspace" | "position">;
type Session = Pick<SessionState, "server" | "workspace" | "position" | "generation">;

/**
 * The file of when the last heartbeat was started, beside the state:
 * `<position>.heartbeat.json`. A position id holds no dot, so `findState`
 * passes over it, as it does the kept charter.
 */
export function heartbeatFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.heartbeat.json`);
}

/**
 * The whole seconds in which the tool-use hook's shell line may skip the CLI,
 * beside the state: `<position>.heartbeat.window`, two numbers of seconds since
 * the epoch and a newline, which `sh` reads with `read` and compares with
 * `date +%s`, so no JSON is parsed in a shell. It names no session: the line
 * starts the CLI whenever the state is newer than it.
 */
export function heartbeatWindowFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.heartbeat.window`);
}

/** The claim a tool-use hook holds while it decides on a heartbeat, beside the state: `<position>.heartbeat.claim`. */
export function heartbeatClaimFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.heartbeat.claim`);
}

/** The file of a stop a session command learned, beside the state: `<position>.stop.json`. */
export function stopFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.stop.json`);
}

/**
 * When a heartbeat was last started for this session, or `undefined` when
 * none was, as far as the file says: one absent, unreadable or kept for
 * another session counts as none, so the worst a bad file costs is one
 * heartbeat more.
 */
export async function readHeartbeatStarted(home: string, session: Session): Promise<number | undefined> {
  const read = await readKeptJson(heartbeatFile(home, session), startedSchema);
  return read !== undefined && sameSession(read, session) ? read.startedAt : undefined;
}

/**
 * Keeps the time a heartbeat was started for this session, in place of any
 * kept, and then the window of whole seconds inside `interval` after it for
 * the shell's test. Its ends round inwards, up at the start and down at the
 * end, so a second the shell skips in is wholly inside the interval.
 */
export async function keepHeartbeatStarted(given: {
  readonly home: string;
  readonly session: Session;
  readonly startedAt: number;
  readonly interval: number;
}): Promise<void> {
  const { home, session, startedAt } = given;
  const value: HeartbeatStarted = { ...keptOf(session), startedAt };
  await write({ home, file: heartbeatFile(home, session), schema: startedSchema, value });
  await keepHeartbeatWindow(given);
}

/**
 * Keeps the window for a heartbeat started at `startedAt`, as well as it can.
 * The window only lets the shell skip the CLI, so one that cannot be written
 * costs a start of the CLI per tool call and never a heartbeat: the old file,
 * if any, holds a window already past, or one the state is newer than.
 */
export async function keepHeartbeatWindow(given: {
  readonly home: string;
  readonly session: Session;
  readonly startedAt: number;
  readonly interval: number;
}): Promise<void> {
  const { home, session, startedAt, interval } = given;
  const from = Math.ceil(startedAt / 1000);
  const until = Math.floor((startedAt + interval) / 1000);
  try {
    await keepFile({
      home,
      workspace: session.workspace,
      file: heartbeatWindowFile(home, session),
      text: `${from} ${until}\n`,
    });
  } catch (error) {
    // Not kept: the shell starts the CLI, which decides as it would without the window.
    if (!isFileSystemError(error)) throw error;
  }
}

/**
 * Runs `decide` while this hook holds the session's heartbeat claim, so two
 * tool-use hooks at once do not both find a minute passed: the claim is made
 * with a link, which fails when the file is there, and it holds the time it
 * was made. A hook that finds a claim decides nothing: `held`. One that finds
 * a claim `interval` or more away from `now`, either way, or holding no time,
 * which a hook that ended before removing it left, removes it and still
 * decides nothing, so the next tool call decides. A claim a few milliseconds
 * later than `now` is another hook's, started at the same moment with a clock
 * read a little later, and is held. A claim gone before it is read was
 * removed by its holder, and nothing is removed, since the name may already
 * be a new hook's claim. A claim that is not a plain file, which no hook
 * makes, is broken too. A claim is removed by name, so two hooks that break
 * one left behind may, rarely, both decide, which costs a heartbeat more. Its
 * holder lets go of it only while it is still its own, so a holder that stalled
 * past a break leaves the claim made in its place. With an endless interval,
 * as the standing join's claim passes, a plain claim holding no time is held
 * instead, left for the caller to judge by what it watched: an exclusive copy,
 * where the file system makes no links, shows a claim empty or part-written
 * before it is filled.
 * Where the file system makes no links, `decide` runs with no claim: two
 * hooks at once may then both start a heartbeat, which costs one more, where
 * refusing would send none.
 */
export async function withHeartbeatClaim<T>(given: {
  readonly home: string;
  readonly session: Session;
  readonly now: number;
  readonly interval: number;
  readonly decide: () => Promise<T>;
  /** How the claim is made from the file written beside it: `link` from `node:fs/promises`, but for a test. */
  readonly link: (made: string, claim: string) => Promise<void>;
}): Promise<Claimed<T>> {
  const { home, session, ...rest } = given;
  return withFileClaim({ claim: heartbeatClaimFile(home, session), ...rest });
}

/** What a claimed decision came to: decided under the claim, or held by another hook. */
export type Claimed<T> = { readonly kind: "decided"; readonly decision: T } | { readonly kind: "held" };

/**
 * Runs `decide` while this process holds the claim at `claim`, by the rules
 * `withHeartbeatClaim` gives: the heartbeat's claim and the told list's are two
 * files claimed the same way.
 */
export async function withFileClaim<T>(given: {
  /** A writer that supplies an exclusive fallback cannot proceed if that fails too. */
  readonly required?: boolean;
  readonly claim: string;
  readonly now: number;
  readonly interval: number;
  readonly decide: () => Promise<T>;
  readonly link: (made: string, claim: string) => Promise<void>;
}): Promise<Claimed<T>> {
  const { claim, now, interval, decide, link } = given;
  // Written whole beside the claim first, so a claim is never seen half made.
  const made = `${claim}.${randomUUID()}.tmp`;
  try {
    const handle = await open(made, "wx", 0o600);
    try {
      await handle.writeFile(`${now}\n`, "utf8");
    } finally {
      await handle.close();
    }
    try {
      await link(made, claim);
    } catch (error) {
      if (!given.required && makesNoLinks(error)) return { kind: "decided", decision: await decide() };
      if (!isCode(error, "EEXIST")) throw error;
      const since = await claimedAt(claim);
      if (since === "gone") return { kind: "held" };
      // With an endless interval the caller judges a claim by what it watched, so a plain one holding no time is held:
      // an exclusive copy, where the file system makes no hard links, shows the claim empty or part-written until it
      // is filled. One that is not a plain file or cannot be read is removed, since the caller's take-over would not
      // remove it.
      const left =
        since === "no time" ? Number.isFinite(interval) : since === undefined || Math.abs(now - since) >= interval;
      if (left) await rm(claim, { force: true, recursive: true });
      return { kind: "held" };
    }
  } finally {
    await rm(made, { force: true });
  }
  const mine = await fileIdentity(claim);
  try {
    return { kind: "decided", decision: await decide() };
  } finally {
    // Let go only while the claim is still this one: another may have broken it as left, and made its own in its place.
    if (mine !== undefined && (await fileIdentity(claim)) === mine) await rm(claim, { force: true });
  }
}

/**
 * The file at `path` as told from one made in its place: its device, its inode, when it was written and its text,
 * since a file system that reuses a removed file's inode and keeps time in whole seconds can repeat the first three.
 */
async function fileIdentity(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    const text = stat.isFile() ? await readFile(path, "utf8") : "";
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${text}`;
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

/** What a file system that makes no hard links answers `link` with. */
const NO_LINKS = ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"] as const;

/** Whether `link` failed because the file system makes no hard links. */
export function makesNoLinks(error: unknown): boolean {
  return NO_LINKS.some((code) => isCode(error, code));
}

/**
 * The time a claim holds: `no time` when it is a plain file whose text is no
 * time, `undefined` when it cannot be read or is not a plain file, or `gone`
 * when its holder removed it.
 */
async function claimedAt(claim: string): Promise<number | undefined | "no time" | "gone"> {
  let text: string;
  try {
    // Read through no link: a link to nothing would read as gone for ever.
    if (!(await lstat(claim)).isFile()) return undefined;
    text = await readFile(claim, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT")) return "gone";
    return undefined;
  }
  return /^\d{1,16}\n$/.test(text) ? Number(text.slice(0, -1)) : "no time";
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/**
 * An error the operating system gave, which carries its code and the call it
 * refused. Node's own argument errors (`ERR_INVALID_ARG_TYPE`) carry a code
 * too but name no call: they are bugs.
 */
export function isFileSystemError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    "syscall" in error &&
    typeof error.syscall === "string"
  );
}

/**
 * The stop kept for this session, if any session command learned one and
 * kept it through `keepStopTold`. One kept for another session is none.
 */
export async function readStop(home: string, session: Session): Promise<KeptStop | undefined> {
  const read = await readKeptJson(stopFile(home, session), stopSchema);
  return read !== undefined && sameSession(read, session) ? read : undefined;
}

/** Keeps a stop for this session, its code as the server gave it. */
export async function keepStop(given: {
  readonly home: string;
  readonly session: Session;
  readonly code: string;
}): Promise<void> {
  const { home, session, code } = given;
  const value: KeptStop = { ...keptOf(session), code };
  await write({ home, file: stopFile(home, session), schema: stopSchema, value });
}

/**
 * Takes away the stop kept for this session, when it is one of `code` alone:
 * the closing of a workspace is the one stop that ends, when `join --again`'s
 * call succeeds after the opening (#455, the owners on PR #464). Any other stop kept since,
 * a later session's included, is left as it is. Like keeping one, the look
 * narrows the window to the moment between reading and removing, and is no lock.
 */
export async function dropStop(given: {
  readonly home: string;
  readonly session: Session;
  readonly code: string;
}): Promise<void> {
  const { home, session, code } = given;
  if ((await readStop(home, session))?.code === code) await rm(stopFile(home, session), { force: true });
}

/**
 * Keeps a stop the server told a session command, beside the state, for the
 * hooks to read. A heartbeat's was the only one kept, and the hooks start
 * none for a session bound to several positions, so a session told by its
 * listener and then joined as another position before a heartbeat counted
 * both as its own for good (22 Dec 2026, #199). A stop that cannot be kept
 * is said in one line, since the command's own ending says the stop.
 *
 * It is kept only while the state still holds the session told it, read
 * again just before writing, as a cursor is: a listener left running while
 * its position is joined again in the same home is told to stop, and its old
 * stop written then would make the tool-use hook's shell start Node on every
 * tool call, or replace the newer session's own stop. Nor is a stop kept for
 * a later generation ever replaced (22 Dec 2026, #210). Like a cursor's, the
 * check narrows the window to the moment between reading and renaming, and
 * is no lock.
 */
export async function keepStopTold(
  io: Pick<PrintingIo, "stderr">,
  given: { readonly home: string; readonly session: Session; readonly code: string; readonly json: boolean },
): Promise<void> {
  const { home, session, code, json } = given;
  const current = await readStateAt(home, session);
  // Gone, unreadable or another session's: the state is whatever replaced it, and the stop is not its own.
  if (!current.ok || current.value.server !== session.server || current.value.generation !== session.generation) {
    return;
  }
  const kept = await readKeptJson(stopFile(home, session), stopSchema);
  // Only this position's own later session counts: a file naming another position or workspace, copied in
  // under this name, is no stop of this one, which readStop reads as none, and is replaced.
  if (
    kept !== undefined &&
    kept.server === session.server &&
    kept.workspace === session.workspace &&
    kept.position === session.position &&
    kept.generation > session.generation
  )
    return;
  try {
    await keepStop({ home, session, code });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "stop_not_kept", reason: errorCode(error) } })}\n`
        : `politburo: the stop could not be kept for the next hook (${errorCode(error)}).\n`,
    );
  }
}

function keptOf(session: Session): Kept {
  return {
    format: KEPT_HEARTBEAT_FORMAT,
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

async function write<T extends Kept>(given: {
  readonly home: string;
  readonly file: string;
  readonly schema: z.ZodType<T>;
  readonly value: T;
}): Promise<void> {
  const { home, file, schema, value } = given;
  // The store never writes what it could not read back.
  if (!schema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
  await keepFile({ home, workspace: value.workspace, file, text: `${JSON.stringify(value, null, 2)}\n` });
}

/** The file that says this session sent a hand-over, beside the state: `<position>.hand-over.json`. */
export function handOverFile(home: string, at: At): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.hand-over.json`);
}

const handOverSchema: z.ZodType<Kept> = z.strictObject(kept);

/**
 * Keeps that this session is sending a hand-over, before it is sent (#538). A
 * hand-over whose answer was lost keeps no stop, and the stop hook would then
 * tell a session that handed over to arm its listener at each turn's end,
 * which the standing instructions forbid once `hand-over` has run. It is not
 * a stop: the server has said nothing yet, so the commands and the other
 * hooks go on as they would, and only the stop hook reads it. It names the
 * generation, not the harness's session: a session that reports in again
 * comes with a new generation and is held as before, but a cleared session
 * the session-start hook binds to the same generation, after a hand-over that
 * never reached the server, is not held at a turn's end. That cost is in the
 * safe direction, as the hook only goes quiet and the session-start hook
 * still says to arm the listener. A hand-over refused takes the mark away
 * again. A mark that cannot be kept is said in one line, and the hand-over is
 * still sent.
 */
export async function keepHandOverSent(
  io: Pick<PrintingIo, "stderr">,
  given: { readonly home: string; readonly session: Session; readonly json: boolean },
): Promise<void> {
  const { home, session, json } = given;
  try {
    await write({ home, file: handOverFile(home, session), schema: handOverSchema, value: keptOf(session) });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "hand_over_not_kept", reason: errorCode(error) } })}\n`
        : `politburo: that this session ran hand-over could not be kept for the stop hook (${errorCode(error)}).\n`,
    );
  }
}

/** Whether this session kept that it sent a hand-over, through {@link keepHandOverSent}. One kept for another session is none. */
export async function handOverSent(home: string, session: Session): Promise<boolean> {
  const read = await readKeptJson(handOverFile(home, session), handOverSchema);
  return read !== undefined && sameSession(read, session);
}

/**
 * Takes away this session's mark of a hand-over sent, once the server refused
 * it, so the stop hook holds the session's turns again. A mark that cannot be
 * taken away is said in one line.
 */
export async function dropHandOverSent(
  io: Pick<PrintingIo, "stderr">,
  given: { readonly home: string; readonly session: Session; readonly json: boolean },
): Promise<void> {
  const { home, session, json } = given;
  if (!(await handOverSent(home, session))) return;
  try {
    await rm(handOverFile(home, session), { force: true });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    io.stderr(
      json
        ? `${JSON.stringify({ warning: { code: "hand_over_not_removed", reason: errorCode(error) } })}\n`
        : `politburo: the mark of this refused hand-over could not be taken away from ${handOverFile(home, session)} (${errorCode(error)}), so the stop hook no longer says to arm the listener: remove it.\n`,
    );
  }
}
