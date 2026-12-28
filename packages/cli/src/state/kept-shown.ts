import { join } from "node:path";
import { z } from "zod";
import { isFileSystemError } from "./kept-heartbeat.ts";
import { keepFile, readKeptJson, readStateAt, type SessionState, workspaceFolder } from "./state.ts";

// What `listen` keeps beside a session's state so a notice it printed that no
// session acked is printed again by the next run (#523). A notice printed as
// its run stopped, or lost behind a filter piped after the listener, reached
// nobody, and the cursor kept past it meant no later receive gave it again.
// The next run lists what is not acked through the cursor and prints it
// again, unless it was printed again within `LISTENER_REARM_MS`: an agent
// that re-arms its listener after each `--once` would otherwise be shown the
// same notice at each arming. Only a showing again starts that window, never
// the first print, so a notice printed just as its run stopped comes back at
// once. A return has no ack and no server listing of what is unread, so the
// return printed is kept here until `fetch-return` fetches it, under the same
// window. Nothing in the file is secret.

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
 * What was shown: each notice printed again, by its delivery, with when, and
 * each return printed and not yet fetched.
 */
export type Shown = {
  readonly notices: Readonly<Record<string, number>>;
  readonly returns: readonly ShownReturn[];
};

/** Nothing shown, which a session with no file has. */
export const NOTHING_SHOWN: Shown = { notices: {}, returns: [] };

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
});

/** The file, beside the state: `<position>.shown.json`. A position id holds no dot, so `findState` passes over it. */
export function shownFile(home: string, at: Pick<SessionState, "workspace" | "position">): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.shown.json`);
}

/** What this session's listener showed: nothing where the file is absent, unreadable or another session's. */
export async function readShown(home: string, session: Session): Promise<Shown> {
  const read = await readKeptJson(shownFile(home, session), shownSchema);
  if (read === undefined || !sameSession(read, session)) return NOTHING_SHOWN;
  return { notices: read.notices, returns: read.returns };
}

/**
 * Keeps what was shown, in place of what was kept, only while the session's
 * state is still this session's, as a listener's promise is kept. Says
 * whether it was kept: a file the file system refuses costs only a notice
 * shown again sooner than the window, so the caller goes on.
 */
export async function keepShown(given: {
  readonly home: string;
  readonly session: Session;
  readonly shown: Shown;
}): Promise<"kept" | "not_kept"> {
  const { home, session, shown } = given;
  try {
    const current = await readStateAt(home, session);
    if (!current.ok || current.value.server !== session.server || current.value.generation !== session.generation) {
      return "not_kept";
    }
    const value: KeptShown = {
      format: KEPT_SHOWN_FORMAT,
      server: session.server,
      workspace: session.workspace,
      position: session.position,
      generation: session.generation,
      notices: shown.notices,
      returns: shown.returns,
    };
    if (!shownSchema.safeParse(value).success) throw new Error("The value does not read as what the file keeps");
    await keepFile({
      home,
      workspace: session.workspace,
      file: shownFile(home, session),
      text: `${JSON.stringify(value)}\n`,
    });
    return "kept";
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return "not_kept";
  }
}

/**
 * Notes the notices report-in handed over and enrol or join printed as shown
 * again at `at`, beside what the session's listener already showed. The
 * session read them in the command's own output, so the listener's next run
 * holds them for the window rather than printing them at once, and prints
 * again only those still not acked once it has passed.
 */
export async function keepShownAtReportIn(given: {
  readonly home: string;
  readonly session: Session;
  readonly deliveries: readonly string[];
  readonly at: number;
}): Promise<void> {
  const { home, session, deliveries, at } = given;
  if (deliveries.length === 0) return;
  const shown = await readShown(home, session);
  const notices = { ...shown.notices, ...Object.fromEntries(deliveries.map((delivery) => [delivery, at])) };
  await keepShown({ home, session, shown: { notices, returns: shown.returns } });
}

/** Takes a fetched return out of what was shown, so no listener prints it again. */
export async function forgetShownReturn(given: {
  readonly home: string;
  readonly session: Session;
  readonly delivery: string;
}): Promise<void> {
  const { home, session, delivery } = given;
  const shown = await readShown(home, session);
  if (!shown.returns.some((each) => each.delivery === delivery)) return;
  await keepShown({
    home,
    session,
    shown: { notices: shown.notices, returns: shown.returns.filter((each) => each.delivery !== delivery) },
  });
}

function sameSession(read: KeptShown, session: Session): boolean {
  return (
    read.server === session.server &&
    read.workspace === session.workspace &&
    read.position === session.position &&
    read.generation === session.generation
  );
}
