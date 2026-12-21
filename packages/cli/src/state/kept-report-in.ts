import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Secret } from "@politburo/core";
import { z } from "zod";
import type { Server } from "../configuration/configuration.ts";
import { isAbsent, replaceFile } from "./state.ts";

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
// command of its own. It is forgotten only when the server refuses, since a
// stored refusal would come back to every later report-in with that
// credential from this home. So every session that reports in from one home
// with one role invite is the same session: give each its own state folder.
// It holds nothing secret: a credential's id is not.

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
    }),
  ),
});

type Kept = z.infer<typeof reportInSchema>["commands"][number];

/** The report-in a command id is kept for. */
export type ReportInFor = { readonly server: Server; readonly code: Secret<string> };

/** The file, in the state folder itself, beside `joined.json`, where no position's state is looked for. */
export function reportInFile(home: string): string {
  return join(home, "report-in.json");
}

/** A report-in's command id, and whether this home had kept it from an earlier report-in with the same credential. */
export type ReportInCommand = { readonly commandId: string; readonly earlier: boolean };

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
  if (found !== undefined) return { commandId: found.commandId, earlier: true };
  await writeKept(home, [...kept, { ...key, commandId: given.made }]);
  return { commandId: given.made, earlier: false };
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
function keyOf(given: ReportInFor): Omit<Kept, "commandId"> {
  const text = given.code.reveal();
  const dot = text.lastIndexOf(".");
  return {
    server: given.server.base,
    workspace: given.server.workspace,
    credential: dot < 0 ? "" : text.slice(0, dot),
  };
}

function sameKey(entry: Kept, key: Omit<Kept, "commandId">): boolean {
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
