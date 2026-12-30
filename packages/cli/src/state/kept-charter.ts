import { randomUUID } from "node:crypto";
import { access, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { err, ok, type Result } from "@politburo/core";
import { z } from "zod";
import { visibleBody } from "../visible/visible.ts";
import { isFileSystemError } from "./kept-heartbeat.ts";
import { CLAIM_WAIT_ENDED, type Claiming, claimIdentity, isClaimWaitEnded, underFileClaim } from "./kept-standing.ts";
import {
  isAbsent,
  keepFile,
  prepareWorkspace,
  readStateAt,
  replaceFile,
  type SessionState,
  workspaceFolder,
} from "./state.ts";

// The charters last handed over to a session, by report-in or by
// `politburo fetch-charter`, kept beside its state so `politburo charter` can
// print them again, after a restart, without a call. They hold nothing
// secret: the control plane generates each from the applied topology. A
// fetch after a re-apply replaces them with a later version for the same
// binding, so the version kept is not always the one enrol kept. The file names the session it was kept for, so a charter is
// never printed for a later session than the one it was given to.

/** The version of the file's shape. */
export const CHARTER_FORMAT: 1 = 1;

/** A held claim is not a permissions failure. */
export function charterKeepingFix(error: unknown): string {
  return isClaimWaitEnded(error)
    ? "Another command holds the charter file or took over the write. Wait for it to finish"
    : "Make the folder writable";
}

/** The charters as the file holds them, with the session they were given to. */
export type KeptCharters = {
  readonly handoverSequence?: number;
  readonly format: typeof CHARTER_FORMAT;
  readonly server: string;
  readonly workspace: string;
  readonly position: string;
  readonly generation: number;
  readonly charters: readonly { readonly topology: string; readonly version: number; readonly text: string }[];
};

const keptSchema: z.ZodType<KeptCharters> = z.strictObject({
  handoverSequence: z.int().positive().exactOptional(),
  format: z.literal(CHARTER_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  position: z.string().min(1),
  generation: z.int().min(1),
  charters: z.array(z.strictObject({ topology: z.string(), version: z.int(), text: z.string() })).min(1),
});

/**
 * The file of one position's charters, beside its state:
 * `<position>.charter.json`. A position id holds no dot, so `findState`,
 * which takes a file's name less `.json` as a position, passes over it.
 */
export function charterFile(home: string, at: { readonly workspace: string; readonly position: string }): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.charter.json`);
}

/**
 * The file that says a charter is due: `<position>.charter-due.json`, kept
 * before the CLI asks for a charter and removed once one is kept. The server
 * stops telling a session its charter changed as soon as it records the
 * handover, so a run cut off between the handover and keeping the charter
 * (a kill, a crash, an answer lost) would leave the older one kept with no
 * word of it again; `listen` fetches the charter first while this file is
 * there. It holds nothing: an earlier session's costs the next one only a
 * second handover, which records the same version.
 */
export function charterDueFile(home: string, at: { readonly workspace: string; readonly position: string }): string {
  return join(workspaceFolder(home, at.workspace), `${at.position}.charter-due.json`);
}

/** Keeps the file that says a charter is due. */
export async function markCharterDue(home: string, at: SessionState): Promise<void> {
  await keepFile({ home, workspace: at.workspace, file: charterDueFile(home, at), text: "{}\n" });
}

/**
 * Whether a charter is due: the file that says so is there. A folder that
 * refuses to say is read as none due, as a file that cannot be kept or
 * removed is passed over: what fetching would keep could not be kept there
 * either.
 */
export async function charterDue(
  home: string,
  at: { readonly workspace: string; readonly position: string },
): Promise<boolean> {
  try {
    await access(charterDueFile(home, at));
    return true;
  } catch (error) {
    if (isAbsent(error) || isFileSystemError(error)) return false;
    throw error;
  }
}

/**
 * Removes the file that says a charter is due, once one is kept. One that
 * cannot be removed stays, and costs the next `listen` a second handover.
 */
export async function clearCharterDue(
  home: string,
  at: { readonly workspace: string; readonly position: string },
): Promise<void> {
  try {
    await rm(charterDueFile(home, at), { force: true });
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
  }
}

/** Compare only within a session and topology. An unplaced answer cannot displace
 * a known handover of the same version. Two unplaced answers keep the old behaviour. */
function newerThan(kept: KeptCharters, fetched: KeptCharters): boolean {
  return fetched.charters.some((each) =>
    kept.charters.some(
      (other) =>
        other.topology === each.topology &&
        (other.version > each.version ||
          (other.version === each.version && (kept.handoverSequence ?? 0) > (fetched.handoverSequence ?? 0))),
    ),
  );
}

type Comparison = {
  readonly now: Awaited<ReturnType<typeof readStateAt>>;
  readonly later: boolean;
  readonly standing: KeptCharters | undefined;
};

/** The result of checking both files together. Report-in may start a new generation.
 * A fetch may only write beside its own session's state. */
async function compare(home: string, incoming: KeptCharters): Promise<Comparison> {
  const now = await readStateAt(home, incoming);
  const before = await readKeptCharters(home, incoming);
  const ours =
    before !== undefined &&
    before.server === incoming.server &&
    before.workspace === incoming.workspace &&
    before.position === incoming.position;
  const later = ours && before.generation > incoming.generation;
  const standing =
    ours && before.generation === incoming.generation && newerThan(before, incoming) ? before : undefined;
  return { now, later, standing };
}

// A writer stalled at rename can outlive the claim. Each writer therefore
// stages once, then invalidates previous candidates before reading the winner.
// A displaced rename either finishes before that read or loses its source.
// Only our own staging names for this position can be removed.
async function invalidatePrevious(given: {
  readonly file: string;
  readonly staged: string;
  readonly owner: string | undefined;
}): Promise<void> {
  const { file, staged, owner } = given;
  const prefix = `${basename(file)}.`;
  const folder = dirname(file);
  const others = (await readdir(folder)).filter(
    (name) =>
      name !== basename(staged) &&
      name.startsWith(prefix) &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.pending$/.test(name.slice(prefix.length)),
  );
  // A stall during staging may have let another writer take over. Check
  // after listing so we never remove that writer’s candidate on resuming.
  if (owner === undefined || (await claimIdentity(`${file}.claim`)) !== owner) {
    throw Object.assign(new Error("Charter claim changed while staging"), { code: CLAIM_WAIT_ENDED });
  }
  for (const name of others) await rm(join(folder, name), { force: true });
}

/** All fetch and report-in writers hold the same claim from the read through the
 * rename. A failed claim permits a read for diagnostics, never an unlocked write. */
export async function keepCharters(given: {
  readonly home: string;
  readonly incoming: KeptCharters;
  readonly source: "fetch" | "report-in";
  readonly claiming: Claiming;
  /** Test seam for a writer stalled after comparing, just before committing. */
  readonly beforeCommit?: () => Promise<void>;
}): Promise<Comparison & { readonly failure: unknown }> {
  const { home, incoming, source, claiming } = given;
  if (!keptSchema.safeParse(incoming).success) throw new Error("The charters do not read as kept charters");
  const file = charterFile(home, incoming);
  try {
    await prepareWorkspace(home, incoming.workspace);
    return await underFileClaim(`${file}.claim`, {
      claiming,
      decide: async () => {
        const owner = await claimIdentity(`${file}.claim`);
        const staged = `${file}.${randomUUID()}.pending`;
        try {
          await replaceFile(staged, `${JSON.stringify(incoming, null, 2)}\n`);
          await invalidatePrevious({ file, staged, owner });
          const result = await compare(home, incoming);
          const { now, later, standing } = result;
          const sameServer = now.ok && now.value.server === incoming.server;
          const blocked =
            source === "fetch"
              ? !sameServer || now.value.generation !== incoming.generation
              : sameServer && now.value.generation > incoming.generation;
          if (!later && !blocked && standing === undefined) {
            await given.beforeCommit?.();
            try {
              await rename(staged, file);
            } catch (error) {
              // A new holder removes our staged file before comparing its answer.
              if (!isAbsent(error) || (await claimIdentity(`${file}.claim`)) === owner) throw error;
              throw Object.assign(new Error("Charter claim changed before rename"), { code: CLAIM_WAIT_ENDED });
            }
          }
          return { ...result, failure: undefined };
        } finally {
          await rm(staged, { force: true });
        }
      },
    });
  } catch (error) {
    if (!isFileSystemError(error) && !isClaimWaitEnded(error)) throw error;
    return { ...(await compare(home, incoming)), failure: error };
  }
}

/**
 * Reads the charters kept for the session `state` holds: `charter_absent`
 * when there is no file, `charter_unreadable` when it does not read, and
 * `charter_other_session` when it was kept for another server, workspace,
 * position or generation, such as when the state was written by a later
 * enrol and the charter was not.
 */
export async function readCharters(
  home: string,
  state: Pick<SessionState, "server" | "workspace" | "position" | "generation">,
): Promise<Result<KeptCharters, { readonly code: "charter_absent" | "charter_unreadable" | "charter_other_session" }>> {
  const read = await readFile(charterFile(home, state), "utf8").then(
    (text) => ({ kind: "read" as const, text }),
    (error: unknown) => ({ kind: isAbsent(error) ? ("charter_absent" as const) : ("charter_unreadable" as const) }),
  );
  if (read.kind !== "read") return err({ code: read.kind });
  const kept = parseKept(read.text);
  if (kept === undefined) return err({ code: "charter_unreadable" });
  const same =
    kept.server === state.server &&
    kept.workspace === state.workspace &&
    kept.position === state.position &&
    kept.generation === state.generation;
  return same ? ok(kept) : err({ code: "charter_other_session" });
}

/**
 * The charters the position's file holds, whichever session they were kept
 * for, or nothing when there is no file or it does not read.
 */
async function readKeptCharters(
  home: string,
  at: { readonly workspace: string; readonly position: string },
): Promise<KeptCharters | undefined> {
  let text: string;
  try {
    text = await readFile(charterFile(home, at), "utf8");
  } catch (error) {
    if (isFileSystemError(error)) return undefined;
    throw error;
  }
  return parseKept(text);
}

function parseKept(text: string): KeptCharters | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = keptSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Each charter's text, as the control plane gave it, ending with a newline,
 * with a blank line between two, through `visibleBody`, as all text a server
 * gave is printed (#130): its tabs and newlines kept and the rest escaped. Every
 * command and hook that prints a charter prints it through this.
 */
export function charterText(charters: readonly { readonly text: string }[]): string {
  return charters.map((each) => visibleBody(each.text.endsWith("\n") ? each.text : `${each.text}\n`)).join("\n");
}
