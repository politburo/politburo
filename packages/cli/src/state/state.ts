import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  err,
  type Id,
  type IdConstructor,
  ok,
  type PositionId,
  positionId,
  type Result,
  Secret,
  type TopologyName,
  topologyName,
} from "@politburo/core";
import { z } from "zod";
import { ENV, type WorkspaceId, workspaceId } from "../configuration/configuration.ts";
import { isPositionKey } from "../position-key/position-key.ts";
import { unmatchedNamed } from "../visible/visible.ts";

// A session's state: what it learnt at report-in and needs for every later
// command. One file per workspace and position, readable by its user alone,
// at `<home>/sessions/<workspace>/<position>.json`. It holds the session's
// tokens, which are `Secret`s in memory and revealed only to write the file.

/** The version of the file's shape, so a later CLI can read an older file or refuse it plainly. */
export const STATE_FORMAT: 1 = 1;

/** The state as the file holds it, and as a value made from report-in's answer gives it: ids and tokens as text. */
export type StoredState = {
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
  readonly sessionToken: string;
  readonly mailboxToken: { readonly text: string; readonly validUntil: number };
  /** Where the next receive starts. */
  readonly cursor: number;
};

/** What one position's session keeps between commands, its ids branded and its tokens wrapped. */
export type SessionState = Omit<
  StoredState,
  "workspace" | "topology" | "position" | "sessionToken" | "mailboxToken"
> & {
  readonly workspace: WorkspaceId;
  readonly topology: TopologyName;
  readonly position: PositionId;
  readonly sessionToken: Secret<string>;
  readonly mailboxToken: { readonly text: Secret<string>; readonly validUntil: number };
};

// An id read by its constructor, so the state holds the branded type the core's own code takes.
function id<Kind extends string>(make: IdConstructor<Kind>): z.ZodType<Id<Kind>, string> {
  return z.string().transform((input, context) => {
    const made = make(input);
    if (made.ok) return made.value;
    context.issues.push({ code: "custom", input, message: made.error.code });
    return z.NEVER;
  });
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
  /** A key named, `<team path>/<segment>`, that no state kept in the workspace holds; it is not kept, since it may be a secret. */
  | { readonly code: "state_key_unknown" }
  /** A key named that several states kept in the workspace hold, which their ids tell apart. */
  | { readonly code: "state_key_ambiguous"; readonly key: string; readonly positions: readonly string[] }
  /** A file or folder that is not JSON, not state, or cannot be read at all, such as one its user may not read. */
  | { readonly code: "state_unreadable"; readonly file: string }
  /**
   * A position given by its id whose state cannot be read, and which the
   * workspace's folder does not list: no file of that name is there, or the
   * folder cannot be listed. `unlisted` is the value as given, which may be
   * a secret pasted in the wrong place (#386), so a line names it only as
   * `unmatchedNamed` does, never whole.
   */
  | { readonly code: "state_unreadable"; readonly folder: string; readonly unlisted: string };

/** Reads a value as state, for a value made from an answer before it is written as much as for a file read back. */
export function parseState(value: unknown): Result<SessionState, { readonly code: "state_invalid" }> {
  const parsed = stateSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err({ code: "state_invalid" });
}

/** State made from what report-in answered, its tokens already wrapped, read as state is. */
export function sessionStateFrom(
  given: Omit<StoredState, "sessionToken" | "mailboxToken"> & Pick<SessionState, "sessionToken" | "mailboxToken">,
): Result<SessionState, { readonly code: "state_invalid" }> {
  const { sessionToken, mailboxToken, ...rest } = given;
  return parseState({
    ...rest,
    sessionToken: sessionToken.reveal(),
    mailboxToken: { text: mailboxToken.text.reveal(), validUntil: mailboxToken.validUntil },
  } satisfies StoredState);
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
 * Writes the state in place of any the position had, atomically and readable
 * by its user alone, through {@link keepFile}. Returns the file's path.
 */
export async function writeState(home: string, state: SessionState): Promise<string> {
  const stored: StoredState = {
    ...state,
    sessionToken: state.sessionToken.reveal(),
    mailboxToken: { text: state.mailboxToken.text.reveal(), validUntil: state.mailboxToken.validUntil },
  };
  // The store never writes what it could not read back.
  if (!parseState(stored).ok) throw new Error("The session's state does not read as state");
  const file = stateFile(home, state);
  await keepFile({ home, workspace: state.workspace, file, text: `${JSON.stringify(stored, null, 2)}\n` });
  return file;
}

/**
 * Writes a file of a workspace's session folder in place of any there,
 * atomically: a new file beside it, made with mode 600 and synced, is renamed
 * over the old, so a reader finds the old file or the new and never part of
 * one. The folders it sits in are made with mode 700; the two of them that
 * are the CLI's own (`sessions` and the workspace's) are set to 700 if they
 * exist with another, and a home folder that already exists is left as it is.
 */
export async function keepFile(given: {
  readonly home: string;
  readonly workspace: string;
  readonly file: string;
  readonly text: string;
}): Promise<void> {
  const { home, workspace, file, text } = given;
  await prepareWorkspace(home, workspace);
  await replaceFile(file, text);
}

/** Make the private workspace folder before creating a file or taking a claim in it. */
export async function prepareWorkspace(home: string, workspace: string): Promise<void> {
  const folder = workspaceFolder(home, workspace);
  await mkdir(home, { recursive: true, mode: 0o700 });
  for (const own of [join(home, "sessions"), folder]) {
    await mkdir(own, { recursive: true, mode: 0o700 });
    await chmod(own, 0o700);
  }
}

/**
 * Writes a file in place of any there, atomically: a new file beside it,
 * made with mode 600 and synced, is renamed over the old, so a reader finds
 * the old file or the new and never part of one. Its folder must exist.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      // The mode given to open is narrowed by the umask, never widened; set it whatever the umask.
      await handle.chmod(0o600);
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Reads one position's state. A file that is absent, or does not read as state, is an error, not a crash. */
export async function readState(file: string): Promise<Result<SessionState, StateError>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return isAbsent(error) ? err({ code: "state_absent", file }) : err({ code: "state_unreadable", file });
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
    if (isPositionKey(position)) return findStateByKey({ home, workspace, key: position });
    // A name that is not an id could reach outside the folder.
    if (!positionId(position).ok) return err({ code: "state_position_invalid" });
    const read = await readStateAt(home, { workspace, position });
    if (read.ok || read.error.code !== "state_unreadable") return read;
    // The file's path holds the id given: it is named whole only when the folder lists it.
    const listed = await keptPositions(home, workspace);
    if (listed.ok && listed.value.includes(position)) return read;
    return err({ code: "state_unreadable", folder: workspaceFolder(home, workspace), unlisted: position });
  }
  const listed = await keptPositions(home, workspace);
  if (!listed.ok) return listed;
  const positions = listed.value;
  const [only, ...others] = positions;
  if (only === undefined) return err({ code: "state_absent", file: workspaceFolder(home, workspace) });
  if (others.length > 0) return err({ code: "state_ambiguous", positions });
  return readStateAt(home, { workspace, position: only });
}

/**
 * The position a command names: `--position`, which takes a key or an id,
 * else `POLITBURO_POSITION`, which takes an id alone (the owners' ruling on
 * #374), else none. An empty value names none. A key in the variable is
 * refused, not looked up: the hooks' shell tests read the variable as the
 * name of a state's file, which a key never is, and a key there would start
 * Node at every tool call.
 */
export function namedPosition(given: {
  readonly flag: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Result<string | undefined, { readonly code: "environment_position_key" }> {
  const named = given.flag ?? given.env[ENV.position];
  if (named === undefined || named === "") return ok(undefined);
  if (given.flag === undefined && isPositionKey(named)) return err({ code: "environment_position_key" });
  return ok(named);
}

/** Why `POLITBURO_POSITION` holding a key is refused, for a person or a session to act on. */
export const ENVIRONMENT_POSITION_KEY: string = `${ENV.position} takes a position's id alone, not its key: set it to the id, or name the key with --position.`;

/**
 * The state kept in the workspace whose position has the key named (#374):
 * files stay named by id, and a key is matched against what each state read
 * keeps. A state that does not read is passed over, since its key cannot be
 * known, but when no state holds the key the first that does not read is
 * the answer, as it is for its id: it may be the one named. Two that hold
 * the key, as a home that kept a retired position's state beside its
 * successor's may, are ambiguous, and named by id.
 */
async function findStateByKey(given: {
  readonly home: string;
  readonly workspace: string;
  readonly key: string;
}): Promise<Result<SessionState, StateError>> {
  const { home, workspace, key } = given;
  const listed = await keptPositions(home, workspace);
  if (!listed.ok) return listed;
  const matching: SessionState[] = [];
  let unreadable: Extract<StateError, { readonly code: "state_unreadable" }> | undefined;
  for (const position of listed.value) {
    const read = await readStateAt(home, { workspace, position });
    if (read.ok) {
      if (read.value.key === key) matching.push(read.value);
    } else if (read.error.code === "state_unreadable") {
      unreadable ??= read.error;
    }
  }
  const [only, ...others] = matching;
  if (only === undefined) return err(unreadable ?? { code: "state_key_unknown" });
  if (others.length > 0) {
    return err({ code: "state_key_ambiguous", key, positions: matching.map((state) => state.position) });
  }
  return ok(only);
}

/**
 * The positions whose state is kept in one workspace's folder, in order of
 * id: each `<id>.json` there, read or not. A file of another kind kept beside
 * a state has a dot before `.json`, which no id holds, so it is not listed.
 */
export async function keptPositions(
  home: string,
  workspace: string,
): Promise<Result<readonly string[], Extract<StateError, { readonly code: "state_absent" | "state_unreadable" }>>> {
  const folder = workspaceFolder(home, workspace);
  let names: readonly string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    return isAbsent(error)
      ? err({ code: "state_absent", file: folder })
      : err({ code: "state_unreadable", file: folder });
  }
  return ok(
    names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((name) => positionId(name).ok)
      .sort(),
  );
}

/**
 * Reads the state of one workspace's position. A file copied or moved to
 * another name holds another session's tokens, so the state must name the
 * workspace and position it was found under; one that names others does not
 * read.
 */
export async function readStateAt(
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

/**
 * Reads a small JSON file kept beside a state, as `schema` reads it: `none`
 * when no file is there, `unreadable` when one is there that cannot be read
 * or is not what it should be, as one a different version of the CLI wrote may
 * be, and `kept` with its value otherwise.
 */
export async function readKeptFile<T>(
  file: string,
  schema: z.ZodType<T>,
): Promise<{ readonly kind: "none" | "unreadable" } | { readonly kind: "kept"; readonly value: T }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return { kind: isAbsent(error) ? "none" : "unreadable" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? { kind: "kept", value: parsed.data } : { kind: "unreadable" };
}

/**
 * Reads a small JSON file kept beside a state, as {@link readKeptFile} does:
 * one that is absent, unreadable or not what it should be reads as nothing kept.
 */
export async function readKeptJson<T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const read = await readKeptFile(file, schema);
  return read.kind === "kept" ? read.value : undefined;
}

/** Whether a file system error is "no such file": any other failure to read is a file that cannot be used. */
export function isAbsent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * How keeping a change to a session's state ended: kept; not kept because the
 * file now holds another session of the position (a later enrol replaced
 * it); or not kept because the file could not be read or written, `reason`
 * naming the error's code.
 */
export type StateKept =
  | { readonly kind: "kept" }
  | { readonly kind: "replaced" }
  | { readonly kind: "not_kept"; readonly reason: string };

/**
 * Keeps `cursor` in the position's state, if the file still holds the
 * session `state` was read as (see {@link keepChange}); a cursor the file
 * already holds past `cursor` is left as it is.
 */
export function keepCursor(given: {
  readonly home: string;
  readonly state: SessionState;
  readonly cursor: number;
}): Promise<StateKept> {
  const { home, state, cursor } = given;
  return keepChange({
    home,
    state,
    // Another command, such as `listen`, may have moved it further meanwhile: a cursor never goes back.
    change: (kept) => (cursor <= kept.cursor ? "unchanged" : { ...kept, cursor }),
  });
}

/**
 * Keeps a new mailbox token in the position's state, if the file still holds
 * the session `state` was read as (see {@link keepChange}); a token the file
 * already holds that is valid as long or longer is left as it is.
 */
export function keepMailboxToken(given: {
  readonly home: string;
  readonly state: SessionState;
  readonly mailboxToken: SessionState["mailboxToken"];
}): Promise<StateKept> {
  const { home, state, mailboxToken } = given;
  return keepChange({
    home,
    state,
    change: (kept) =>
      mailboxToken.validUntil <= kept.mailboxToken.validUntil ? "unchanged" : { ...kept, mailboxToken },
  });
}

/**
 * Writes `change` of the position's state, if the file still holds the
 * session `state` was read as: the same server and generation. The file is
 * read again first, since an enrol may have replaced it while the command
 * ran, and writing the state read earlier would put a replaced session's
 * tokens over the current one's; the change is made to what the file holds
 * now. This narrows the window to the moment between reading and renaming;
 * it is no lock, and an enrol renamed in that moment is overwritten. A file
 * gone or unreadable is not written again: the session's state is whatever
 * removed it.
 */
async function keepChange(given: {
  readonly home: string;
  readonly state: SessionState;
  readonly change: (kept: SessionState) => SessionState | "unchanged";
}): Promise<StateKept> {
  const { home, state, change } = given;
  const kept = await findState({ home, workspace: state.workspace, position: state.position });
  if (!kept.ok) return { kind: "not_kept", reason: kept.error.code };
  if (kept.value.server !== state.server || kept.value.generation !== state.generation) return { kind: "replaced" };
  const changed = change(kept.value);
  if (changed === "unchanged") return { kind: "kept" };
  try {
    await writeState(home, changed);
  } catch (error) {
    return { kind: "not_kept", reason: errorCode(error) };
  }
  return { kind: "kept" };
}

/** A file system error's code, such as `EACCES`, never its message, which holds the path. */
export function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "an error";
}

/**
 * Where a state that cannot be read was looked for: its file, whose name a
 * home that lists it shows anyway, or, for a position given that the folder
 * does not list, the folder and the value named as `unmatchedNamed` names it
 * (#386).
 */
export function unreadableStateWhere(error: Extract<StateError, { readonly code: "state_unreadable" }>): string {
  return "file" in error
    ? `in ${error.file}`
    : `of the position given (${unmatchedNamed(error.unlisted)}) in ${error.folder}`;
}
