import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { keepFile, type SessionState, workspaceFolder } from "./state.ts";

// What the session kit keeps beside a session's state between hooks: when
// the tool-use hook last started a heartbeat, so it starts at most one a
// minute without waiting for any, and a stop a heartbeat learned, so the next
// tool-use hook tells the agent. Each file names the session it was kept for,
// so nothing kept for one session is read for a later one. Neither holds
// anything secret.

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

/** A stop a heartbeat was answered with. */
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

/** The file of a stop a heartbeat learned, beside the state: `<position>.stop.json`. */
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
  const read = await readKept(heartbeatFile(home, session), startedSchema);
  return read !== undefined && sameSession(read, session) ? read.startedAt : undefined;
}

/** Keeps the time a heartbeat was started for this session, in place of any kept. */
export async function keepHeartbeatStarted(given: {
  readonly home: string;
  readonly session: Session;
  readonly startedAt: number;
}): Promise<void> {
  const { home, session, startedAt } = given;
  const value: HeartbeatStarted = { ...keptOf(session), startedAt };
  await write({ home, file: heartbeatFile(home, session), schema: startedSchema, value });
}

/** The stop kept for this session, if a heartbeat learned one; one kept for another session is none. */
export async function readStop(home: string, session: Session): Promise<KeptStop | undefined> {
  const read = await readKept(stopFile(home, session), stopSchema);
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

// A file that is absent, unreadable or not what it should be reads as nothing kept.
async function readKept<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    // Absent or not readable alike: nothing kept that can be used.
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
