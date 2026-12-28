import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Server } from "../configuration/configuration.ts";
import { HARNESS_ID_VARIABLES, type Harness, type OwnSession } from "../standing/standing.ts";
import { isAbsent, replaceFile } from "./state.ts";

// What this home keeps of its standing joins, per server, workspace, topology
// and harness id (#491). A standing join cannot key its command id by its
// credential, as `report-in.json` does, since the CLI never reads the
// invite's text: so it keeps one id per server, workspace, topology and
// harness id, made before the first call, and beside it the session that
// join got, its position and generation, which the next join sends so the
// server can find its own session and bind nothing. Keyed by the harness id,
// a second conversation in the home sends neither the first one's id nor its
// session. A join that gives no harness id keeps nothing here: its command id
// lives only in the running command, for its own retries, so two
// conversations of a harness that gives no id never share an id or a seat.
// It holds nothing secret: neither a harness id nor a position is one.

/** The version of the file's shape. */
export const STANDING_FORMAT: 1 = 1;

const standingSchema = z.strictObject({
  format: z.literal(STANDING_FORMAT),
  joins: z.array(
    z.strictObject({
      server: z.string(),
      workspace: z.string(),
      topology: z.string(),
      harness: z.strictObject({ variable: z.enum(HARNESS_ID_VARIABLES), id: z.string().min(1) }),
      commandId: z.string().min(1).exactOptional(),
      session: z.strictObject({ position: z.string().min(1), generation: z.int().positive() }).exactOptional(),
    }),
  ),
});

type Kept = z.infer<typeof standingSchema>["joins"][number];

/** Which standing join of this home a command id and a session are kept for. */
export type StandingFor = { readonly server: Server; readonly topology: string; readonly harness: Harness };

/** The file, in the state folder itself, beside `report-in.json`. */
export function standingFile(home: string): string {
  return join(home, "standing.json");
}

/** A standing join's command id, whether it was kept from an earlier join, and the session kept beside it, if any. */
export type StandingCommand = { readonly commandId: string; readonly earlier: boolean; readonly own?: OwnSession };

/**
 * The command id of this home's standing join for `given`: the one kept, or
 * `made` kept in its place, with the session kept beside it. Throws when the
 * file cannot be read or written, since a join sent under an id that is not
 * kept could take a second seat on a re-run.
 */
export async function standingCommandId(
  home: string,
  given: StandingFor & { readonly made: string },
): Promise<StandingCommand> {
  const kept = await readKept(home);
  const found = kept.find((entry) => sameKey(entry, given));
  const own = found?.session;
  if (found?.commandId !== undefined) {
    return { commandId: found.commandId, earlier: true, ...(own === undefined ? {} : { own }) };
  }
  await writeKept(home, [
    ...kept.filter((entry) => !sameKey(entry, given)),
    { ...keyOf(given), commandId: given.made, ...(own === undefined ? {} : { session: own }) },
  ]);
  return { commandId: given.made, earlier: false, ...(own === undefined ? {} : { own }) };
}

/** Keeps the session a standing join got, beside its command id. Throws as {@link standingCommandId} does. */
export async function keepStandingSession(
  home: string,
  given: StandingFor & { readonly commandId: string; readonly session: OwnSession },
): Promise<void> {
  const kept = await readKept(home);
  const entry: Kept = { ...keyOf(given), commandId: given.commandId, session: given.session };
  await writeKept(home, [...kept.filter((other) => !sameKey(other, given)), entry]);
}

/**
 * Forgets the command id of the standing join for `given`, after a refusal or
 * a replay that is no longer accepted, so the next join is a new command; the
 * session kept beside it stays, since the server still judges whether it is
 * this join's own.
 */
export async function forgetStandingCommand(home: string, given: StandingFor): Promise<void> {
  const kept = await readKept(home);
  const found = kept.find((entry) => sameKey(entry, given));
  if (found?.commandId === undefined) return;
  const rest = kept.filter((entry) => !sameKey(entry, given));
  const left: readonly Kept[] =
    found.session === undefined ? rest : [...rest, { ...keyOf(given), session: found.session }];
  if (left.length === 0) {
    await rm(standingFile(home), { force: true });
    return;
  }
  await writeKept(home, left);
}

function keyOf(given: StandingFor): Pick<Kept, "server" | "workspace" | "topology" | "harness"> {
  return {
    server: given.server.base,
    workspace: given.server.workspace,
    topology: given.topology,
    harness: { variable: given.harness.variable, id: given.harness.id },
  };
}

function sameKey(entry: Kept, given: StandingFor): boolean {
  return (
    entry.server === given.server.base &&
    entry.workspace === given.server.workspace &&
    entry.topology === given.topology &&
    entry.harness.variable === given.harness.variable &&
    entry.harness.id === given.harness.id
  );
}

// A file that does not read is read as holding nothing: the ids in it are
// lost, which costs a re-run its replay and its own seat until the presence
// window passes, and it is written over.
async function readKept(home: string): Promise<readonly Kept[]> {
  let text: string;
  try {
    text = await readFile(standingFile(home), "utf8");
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
  const parsed = standingSchema.safeParse(value);
  return parsed.success ? parsed.data.joins : [];
}

async function writeKept(home: string, joins: readonly Kept[]): Promise<void> {
  // A home folder that already exists is left as it is, as the state's writer leaves it.
  await mkdir(home, { recursive: true, mode: 0o700 });
  await replaceFile(standingFile(home), `${JSON.stringify({ format: STANDING_FORMAT, joins }, null, 2)}\n`);
}
