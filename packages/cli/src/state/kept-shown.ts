import { join } from "node:path";
import { z } from "zod";
import { isFileSystemError } from "./kept-heartbeat.ts";
import {
  errorCode,
  keepFile,
  readKeptJson,
  readStateAt,
  type SessionState,
  type StateKept,
  workspaceFolder,
} from "./state.ts";

// What `listen` keeps beside a session's state so a notice it printed that
// this session has not acked is printed again by the next run (#523). A notice
// printed as its run stopped, or lost behind a filter piped after the
// listener, reached nobody, and the cursor kept past it meant no later receive gave it again.
// The next run lists what is not acked through the cursor and prints it
// again, unless it was printed again within `LISTENER_REARM_MS`: an agent
// that re-arms its listener after each `--once` would otherwise be shown the
// same notice at each arming. Only a showing again starts that window, never
// the first print, so a notice printed just as its run stopped comes back at
// once. A return has no ack and no server listing of what is unread, so the
// return printed is kept here until `fetch-return` fetches it, under the same
// window; one fetched before any listener printed it is kept as fetched, so
// the receive that later brings it does not keep it to print again. Nothing
// in the file is secret.

/** The version of the file's shape. */
export const KEPT_SHOWN_FORMAT: 1 = 1;

/** A return the listener printed and that `fetch-return` has not fetched, and when it was last printed again. */
export type ShownReturn = {
  readonly delivery: string;
  readonly message: string;
  readonly cursor: number;
  readonly shownAgain?: number;
};

/**
 * What was shown: each notice printed again, by its delivery, with when, each
 * return printed and not yet fetched, and each return fetched before a
 * listener printed it, by its delivery.
 */
export type Shown = {
  readonly notices: Readonly<Record<string, number>>;
  readonly returns: readonly ShownReturn[];
  readonly fetched: readonly string[];
};

/** Nothing shown, which a session with no file has. */
export const NOTHING_SHOWN: Shown = { notices: {}, returns: [], fetched: [] };

/**
 * The most returns kept as fetched. One is taken out when a receive brings it,
 * so only those no listener will receive stay, such as one read by `inbox
 * --advance`; past the bound the oldest goes, which costs at most a return
 * printed once more.
 */
export const FETCHED_KEPT_MAX = 100;

type Session = Pick<SessionState, "server" | "workspace" | "position" | "generation">;

type KeptShown = Shown & {
  readonly format: typeof KEPT_SHOWN_FORMAT;
  readonly server: string;
  readonly workspace: string;
  readonly position: string;
  readonly generation: number;
};

const shownSchema: z.ZodType<KeptShown> = z.strictObject({
  format: z.literal(KEPT_SHOWN_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
  notices: z.record(z.string().min(1), z.int()),
  returns: z.array(
    z.strictObject({
      delivery: z.string().min(1),
      message: z.string().min(1),
      cursor: z.int(),
      shownAgain: z.int().exactOptional(),
    }),
  ),
  fetched: z.array(z.string().min(1)).max(FETCHED_KEPT_MAX),
});

/** The file, beside the state: `<position>.shown.json`. A position id holds no dot, so `findState` passes over it. */
export function shownFile(home: string, at: Pick<SessionState, "workspace" | "position">): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.shown.json`);
}

/** What this session's listener showed: nothing where the file is absent, unreadable or another session's. */
export async function readShown(home: string, session: Session): Promise<Shown> {
  const read = await readKeptJson(shownFile(home, session), shownSchema);
  if (read === undefined || !sameSession(read, session)) return NOTHING_SHOWN;
  return { notices: read.notices, returns: read.returns, fetched: read.fetched };
}

/**
 * Keeps what was shown, in place of what was kept, only while the session's
 * state is still this session's, as a listener's promise is kept. Says
 * whether it was kept: a file the file system refuses costs only a notice
 * shown again sooner than the window, so a caller keeping a notice goes on;
 * a return not kept would be printed by no later run, so its caller stops.
 */
export async function keepShown(given: {
  readonly home: string;
  readonly session: Session;
  readonly shown: Shown;
}): Promise<StateKept> {
  const { home, session, shown } = given;
  try {
    const current = await readStateAt(home, session);
    // A state that cannot be read is no later session's: only one read as another server or generation is.
    if (!current.ok) return { kind: "not_kept", reason: current.error.code };
    if (current.value.server !== session.server || current.value.generation !== session.generation) {
      return { kind: "replaced" };
    }
    const value: KeptShown = {
      format: KEPT_SHOWN_FORMAT,
      server: session.server,
      workspace: session.workspace,
      position: session.position,
      generation: session.generation,
      notices: shown.notices,
      returns: shown.returns,
      fetched: shown.fetched,
    };
    if (!shownSchema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
    await keepFile({
      home,
      workspace: session.workspace,
      file: shownFile(home, session),
      text: `${JSON.stringify(value)}\n`,
    });
    return { kind: "kept" };
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return { kind: "not_kept", reason: errorCode(error) };
  }
}

/**
 * Reads what was shown, changes it and keeps the change, so each write
 * changes only what its caller changed and leaves what another command kept
 * since the caller last read. A change that leaves it as it was keeps
 * nothing, and counts as kept.
 */
export async function changeShown(given: {
  readonly home: string;
  readonly session: Session;
  readonly change: (shown: Shown) => Shown;
}): Promise<StateKept> {
  const { home, session, change } = given;
  const shown = await readShown(home, session);
  const changed = change(shown);
  if (changed === shown) return { kind: "kept" };
  return keepShown({ home, session, shown: changed });
}

/**
 * What `fetch-return` keeps of a return it fetched: taken out of what was
 * shown, or, where no listener printed it yet, kept as fetched, so none
 * prints it again.
 */
export function fetchedReturn(shown: Shown, delivery: string): Shown {
  if (shown.returns.some((each) => each.delivery === delivery)) {
    return { ...shown, returns: shown.returns.filter((each) => each.delivery !== delivery) };
  }
  if (shown.fetched.includes(delivery)) return shown;
  return { ...shown, fetched: [...shown.fetched, delivery].slice(-FETCHED_KEPT_MAX) };
}

/**
 * What a listener keeps of a return it printed: kept to print again, unless
 * it was fetched already, when it is taken out of the fetched, since no
 * receive brings it again.
 */
export function printedReturn(shown: Shown, returned: ShownReturn): Shown {
  if (shown.fetched.includes(returned.delivery)) {
    return { ...shown, fetched: shown.fetched.filter((each) => each !== returned.delivery) };
  }
  if (shown.returns.some((each) => each.delivery === returned.delivery)) return shown;
  return { ...shown, returns: [...shown.returns, returned] };
}

function sameSession(read: KeptShown, session: Session): boolean {
  return (
    read.server === session.server &&
    read.workspace === session.workspace &&
    read.position === session.position &&
    read.generation === session.generation
  );
}
