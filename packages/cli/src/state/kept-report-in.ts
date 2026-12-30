import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { positionId, type Secret } from "@politburo/core";
import { z } from "zod";
import type { Server } from "../configuration/configuration.ts";
import { isAbsent, readKeptFile, replaceFile } from "./state.ts";

// The command id of each report-in from this home, per credential. The
// server replays a report-in by its command id, scoped to the credential
// presented. A code is redeemed once, but a role invite is redeemed by
// several sessions, and nothing in its text tells it from a code: a fixed id
// for every report-in would give every session that joins by one invite the
// first one's position and token. So each credential's report-in is sent
// under an id made for it and kept from before the call, so that one run
// again, after an answer that never arrived or after a success, as enrol is
// run again to keep a charter, gets the same session back rather than
// burning a code or taking a second position. It is kept per server,
// workspace and credential, so another invite or code from this home is a
// command of its own. It is forgotten when the server refuses, since a
// stored refusal would come back to every later report-in with that
// credential from this home, and replaced when the server says the session
// it gives back holds a retired position, which a role invite would
// otherwise never leave (23 Dec 2026, #258). So every session that reports
// in from one home with one role invite is the same session: give each its
// own state folder. Beside each id is the position its report-in kept, so a
// retired answer is tied to the state it belongs to, and whether the id was
// made after a retired one, so a code, used once, is told as retired on
// every run, and, for an id an earlier CLI kept with no position beside it,
// a legacy mark that the home's states told retired are still to clear.
// New cleanups use a separate list so older readers keep every id. It holds nothing secret: neither a credential's id nor a
// position's is.

/** The version of the file's shape. */
export const REPORT_IN_FORMAT: 1 = 1;

const reportInSchema = z.strictObject({
  format: z.literal(REPORT_IN_FORMAT),
  commands: z.array(
    z.strictObject({
      server: z.string(),
      workspace: z.string(),
      credential: z.string(),
      commandId: z.string().min(1),
      position: z.string().min(1).exactOptional(),
      afterRetired: z.literal(true).exactOptional(),
      clearsTold: z.literal(true).exactOptional(),
    }),
  ),
});

type Kept = z.infer<typeof reportInSchema>["commands"][number];

type Key = Pick<Kept, "server" | "workspace" | "credential">;

/** The report-in a command id is kept for. */
export type ReportInFor = { readonly server: Server; readonly code: Secret<string> };

/** The file, in the state folder itself, beside `joined.json`, where no position's state is looked for. */
export function reportInFile(home: string): string {
  return join(home, "report-in.json");
}

// An older CLI rejects the whole command file on an unknown field. Keep the
// work left by a retired replay separately, scoped to the same credential.
const retiredSchema = z.strictObject({
  format: z.literal(1),
  positions: z.array(z.string().refine((id) => positionId(id).ok)),
});

export type PendingRetirements = { readonly file: string; readonly positions: readonly string[] };

/** Record every retirement before moving the position beside the command id. A retry may have another to add. */
export async function keepRetirements(
  home: string,
  given: ReportInFor & { readonly earlier: readonly string[]; readonly current: string },
): Promise<PendingRetirements | { readonly unreadable: string } | undefined> {
  const key = createHash("sha256")
    .update(JSON.stringify(keyOf(given)))
    .digest("hex");
  const file = join(home, `retired-${key}.json`);
  const read = await readKeptFile(file, retiredSchema);
  if (read.kind === "unreadable") return { unreadable: file };
  if (read.kind === "none" && given.earlier.length === 0) return undefined;
  const positions = new Set(read.kind === "kept" ? read.value.positions : []);
  for (const id of given.earlier) if (positionId(id).ok) positions.add(id);
  positions.delete(given.current);
  const pending = [...positions];
  if (given.earlier.length > 0) {
    await replaceFile(file, `${JSON.stringify({ format: 1, positions: pending })}\n`);
  }
  return { file, positions: pending };
}

/**
 * A report-in's command id, whether this home had kept it from an earlier
 * report-in with the same credential, the position that report-in kept, and
 * whether the id was made after the server said the session an earlier id
 * gave back holds a retired position, and whether the home's states told
 * retired are still to clear, for an id an earlier CLI kept with no position.
 */
export type ReportInCommand = {
  readonly commandId: string;
  readonly earlier: boolean;
  readonly position?: string;
  readonly afterRetired?: true;
  readonly clearsTold?: true;
};

/** What a report-in keeps beside its command id: the position it kept, and whether the id follows a retired one. */
export type KeptBeside =
  | { readonly position: string; readonly afterRetired?: true }
  | { readonly position: string; readonly afterRetired: true; readonly clearsTold: true }
  | { readonly afterRetired: true };

/**
 * How a report-in's command id is kept and its body made: by its credential
 * for a code, by the harness's id for a standing invite, whose text the CLI
 * never reads (#491). Each throws as {@link reportInCommandId} does.
 */
export interface ReportInKeeping {
  /** The id kept, or `made` kept in its place. */
  readonly commandId: (made: string) => Promise<ReportInCommand>;
  /**
   * Keeps `commandId` in place of the id this run sent, with what is kept
   * beside it, and answers the id now kept: `commandId`, or, where runs share
   * the keeping, the one another run kept in place of this run's, which this
   * run then sends too, so the two send one id (second review).
   */
  readonly keep: (commandId: string, kept: KeptBeside) => Promise<string>;
  /**
   * Keeps `kept` beside `commandId`, the id this run sent, once its answer was
   * read, taking up no id, since this run sends nothing more. The standing
   * keeping writes only while its file holds that id or none, writing it back
   * where none is, as `keep` does: another run's id kept since is that run's to
   * keep beside and to take away. The keeping by code writes whatever id it
   * holds.
   */
  readonly keepAnswered: (commandId: string, kept: KeptBeside) => Promise<void>;
  /** Forgets the id, which the server refused: the next is a new command. */
  readonly forget: () => Promise<void>;
  /** The report-in's body under `commandId`, the one place its credential is revealed. */
  readonly body: (commandId: string) => Readonly<Record<string, unknown>>;
}

/** The keeping of a report-in with an enrolment code or an invite's, keyed by the credential's id. */
export function keptByCode(home: string, given: ReportInFor): ReportInKeeping {
  return {
    commandId: async (made) => await reportInCommandId(home, { ...given, made }),
    keep: async (commandId, kept) => {
      await keepReportIn(home, { ...given, commandId, kept });
      return commandId;
    },
    keepAnswered: async (commandId, kept) => {
      await keepReportIn(home, { ...given, commandId, kept });
    },
    forget: async () => await forgetReportIn(home, given),
    body: (commandId) => ({ commandId, code: given.code.reveal() }),
  };
}

/**
 * The command id of a report-in from this home with this credential: the one kept, or `made` kept in its place. Throws when the file
 * cannot be read or written, since a report-in sent under an id that is not
 * kept would take a second session on a re-run.
 */
export async function reportInCommandId(
  home: string,
  given: ReportInFor & { readonly made: string },
): Promise<ReportInCommand> {
  const kept = await readKept(home);
  const key = keyOf(given);
  const found = kept.find((entry) => sameKey(entry, key));
  if (found !== undefined) {
    const { commandId, position, afterRetired, clearsTold } = found;
    return {
      commandId,
      earlier: true,
      ...(position === undefined ? {} : { position }),
      ...(afterRetired === undefined ? {} : { afterRetired }),
      ...(clearsTold === undefined ? {} : { clearsTold }),
    };
  }
  await writeKept(home, [...kept, { ...key, commandId: given.made }]);
  return { commandId: given.made, earlier: false };
}

/**
 * Keeps `commandId` as the report-in with this credential in place of any
 * kept, with the position it kept or the mark that it was made after a
 * retired one. Throws as {@link reportInCommandId} does.
 */
export async function keepReportIn(
  home: string,
  given: ReportInFor & {
    readonly commandId: string;
    readonly kept: KeptBeside;
  },
): Promise<void> {
  const kept = await readKept(home);
  const key = keyOf(given);
  const entry: Kept = { ...key, commandId: given.commandId, ...given.kept };
  await writeKept(home, [...kept.filter((other) => !sameKey(other, key)), entry]);
}

/** Forgets the report-in with this credential, which the server refused: the next is a new command. */
export async function forgetReportIn(home: string, given: ReportInFor): Promise<void> {
  const kept = await readKept(home);
  const key = keyOf(given);
  const rest = kept.filter((entry) => !sameKey(entry, key));
  if (rest.length === kept.length) return;
  if (rest.length === 0) {
    await rm(reportInFile(home), { force: true });
    return;
  }
  await writeKept(home, rest);
}

// The credential's id, the text before its last dot, as every credential the
// server issues is written. The CLI checks no credential: a text with no dot
// is keyed by nothing, and the server refuses it, which forgets it again.
function keyOf(given: ReportInFor): Key {
  const text = given.code.reveal();
  const dot = text.lastIndexOf(".");
  return {
    server: given.server.base,
    workspace: given.server.workspace,
    credential: dot < 0 ? "" : text.slice(0, dot),
  };
}

function sameKey(entry: Kept, key: Key): boolean {
  return entry.server === key.server && entry.workspace === key.workspace && entry.credential === key.credential;
}

// A file that does not read is read as holding nothing: the ids in it are
// lost, which costs a re-run its replay, and it is written over.
async function readKept(home: string): Promise<readonly Kept[]> {
  let text: string;
  try {
    text = await readFile(reportInFile(home), "utf8");
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  const parsed = reportInSchema.safeParse(value);
  return parsed.success ? parsed.data.commands : [];
}

async function writeKept(home: string, commands: readonly Kept[]): Promise<void> {
  // A home folder that already exists is left as it is, as the state's writer leaves it.
  await mkdir(home, { recursive: true, mode: 0o700 });
  await replaceFile(reportInFile(home), `${JSON.stringify({ format: REPORT_IN_FORMAT, commands }, null, 2)}\n`);
}
