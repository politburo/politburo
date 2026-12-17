import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, positionId, type Result, Secret, topologyName } from "@politburo/core";
import { z } from "zod";
import { workspaceId } from "../configuration/configuration.ts";

// A session's state: what it learnt at report-in and needs for every later
// command. One file per workspace and position, readable by its user alone,
// at `<home>/sessions/<workspace>/<position>.json`. It holds the session's
// tokens, which are `Secret`s in memory and revealed only to write the file.

/** The version of the file's shape, so a later CLI can read an older file or refuse it plainly. */
export const STATE_FORMAT: 1 = 1;

/** What one position's session keeps between commands, its tokens wrapped. */
export type SessionState = {
  readonly format: typeof STATE_FORMAT;
  /** The base URL the session reported in at. */
  readonly server: string;
  readonly workspace: string;
  readonly topology: string;
  readonly position: string;
  readonly key: string;
  readonly team: string;
  readonly role: string;
  readonly generation: number;
  readonly sessionToken: Secret<string>;
  readonly mailboxToken: { readonly text: Secret<string>; readonly validUntil: number };
  /** Where the next receive starts. */
  readonly cursor: number;
};

/** The state as the file holds it, and as a value made from report-in's answer gives it: the tokens as text. */
export type StoredState = Omit<SessionState, "sessionToken" | "mailboxToken"> & {
  readonly sessionToken: string;
  readonly mailboxToken: { readonly text: string; readonly validUntil: number };
};

function id(make: (text: string) => { readonly ok: boolean }): z.ZodString {
  return z.string().refine((text) => make(text).ok, { message: "not an id" });
}

const secretText = z
  .string()
  .min(1)
  .transform((text) => new Secret(text));

const stateSchema: z.ZodType<SessionState, StoredState> = z.strictObject({
  format: z.literal(STATE_FORMAT),
  server: z.string().min(1),
  workspace: id(workspaceId),
  topology: id(topologyName),
  position: id(positionId),
  key: z.string(),
  team: z.string(),
  role: z.string(),
  generation: z.int().min(1),
  sessionToken: secretText,
  mailboxToken: z.strictObject({ text: secretText, validUntil: z.int() }),
  cursor: z.int().min(0),
});

/** Why no state could be used: none for the position, several to choose from, or a file that does not read. */
export type StateError =
  | { readonly code: "state_absent"; readonly file: string }
  | { readonly code: "state_ambiguous"; readonly positions: readonly string[] }
  | { readonly code: "state_position_invalid" }
  /** A file or folder that is not JSON, not state, or cannot be read at all, such as one its user may not read. */
  | { readonly code: "state_unreadable"; readonly file: string };

/** Reads a value as state, for a value made from an answer before it is written as much as for a file read back. */
export function parseState(value: unknown): Result<SessionState, { readonly code: "state_invalid" }> {
  const parsed = stateSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err({ code: "state_invalid" });
}

/** The folder of one workspace's states. */
export function workspaceFolder(home: string, workspace: string): string {
  return join(home, "sessions", workspace);
}

/** The file of one position's state. Both names are ids, so neither can leave the folder. */
export function stateFile(home: string, state: { readonly workspace: string; readonly position: string }): string {
  return join(workspaceFolder(home, state.workspace), `${state.position}.json`);
}

/**
 * Writes the state in place of any the position had, atomically: a new file
 * beside it, made with mode 600 and synced, is renamed over the old, so a
 * reader finds the old state or the new and never part of one. The folders
 * the state sits in are made with mode 700; the two of them that are the
 * CLI's own (`sessions` and the workspace's) are set to 700 if they exist
 * with another, and a home folder that already exists is left as it is.
 * Returns the file's path.
 */
export async function writeState(home: string, state: SessionState): Promise<string> {
  const stored: StoredState = {
    ...state,
    sessionToken: state.sessionToken.reveal(),
    mailboxToken: { text: state.mailboxToken.text.reveal(), validUntil: state.mailboxToken.validUntil },
  };
  // The store never writes what it could not read back.
  if (!parseState(stored).ok) throw new Error("The session's state does not read as state");
  const folder = workspaceFolder(home, state.workspace);
  await mkdir(home, { recursive: true, mode: 0o700 });
  for (const own of [join(home, "sessions"), folder]) {
    await mkdir(own, { recursive: true, mode: 0o700 });
    await chmod(own, 0o700);
  }
  const file = stateFile(home, state);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      // The mode given to open is narrowed by the umask, never widened; set it whatever the umask.
      await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(stored, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return file;
}

/** Reads one position's state. A file that is absent, or does not read as state, is an error, not a crash. */
export async function readState(file: string): Promise<Result<SessionState, StateError>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return err({ code: isAbsent(error) ? "state_absent" : "state_unreadable", file });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return err({ code: "state_unreadable", file });
  }
  const state = parseState(value);
  return state.ok ? state : err({ code: "state_unreadable", file });
}

/**
 * The state a command acts as, in one workspace: the named position's, or,
 * with none named, the only one there is. With several and none named, the
 * caller must choose, by `POLITBURO_POSITION` or a flag.
 */
export async function findState(given: {
  readonly home: string;
  readonly workspace: string;
  readonly position: string | undefined;
}): Promise<Result<SessionState, StateError>> {
  const { home, workspace, position } = given;
  if (position !== undefined) {
    // A name that is not an id could reach outside the folder.
    if (!positionId(position).ok) return err({ code: "state_position_invalid" });
    return readStateOf(home, { workspace, position });
  }
  const folder = workspaceFolder(home, workspace);
  let names: readonly string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    return err({ code: isAbsent(error) ? "state_absent" : "state_unreadable", file: folder });
  }
  const positions = names
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .filter((name) => positionId(name).ok)
    .sort();
  const [only, ...others] = positions;
  if (only === undefined) return err({ code: "state_absent", file: folder });
  if (others.length > 0) return err({ code: "state_ambiguous", positions });
  return readStateOf(home, { workspace, position: only });
}

// A file copied or moved to another name holds another session's tokens, so the
// state must name the workspace and position it was found under.
async function readStateOf(
  home: string,
  at: { readonly workspace: string; readonly position: string },
): Promise<Result<SessionState, StateError>> {
  const file = stateFile(home, at);
  const read = await readState(file);
  if (read.ok && (read.value.workspace !== at.workspace || read.value.position !== at.position)) {
    return err({ code: "state_unreadable", file });
  }
  return read;
}

// Only "no such file" is absence; any other failure to read is a state that cannot be used.
function isAbsent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
