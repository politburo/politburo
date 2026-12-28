import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Secret } from "@politburo/core";
import { z } from "zod";
import type { Server } from "../configuration/configuration.ts";
import { HARNESS_ID_VARIABLES, type Harness, type OwnSession, standingReportInBody } from "../standing/standing.ts";
import type { KeptBeside, ReportInCommand, ReportInKeeping } from "./kept-report-in.ts";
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
// Each key has a file of its own, so two conversations that join at once
// never write over each other's entry. It holds nothing secret: neither a
// harness id nor a position is one.

/** The version of the file's shape. */
export const STANDING_FORMAT: 1 = 1;

const keptSchema = z.strictObject({
  server: z.string(),
  workspace: z.string(),
  topology: z.string(),
  harness: z.strictObject({ variable: z.enum(HARNESS_ID_VARIABLES), id: z.string().min(1) }),
  commandId: z.string().min(1).exactOptional(),
  position: z.string().min(1).exactOptional(),
  afterRetired: z.literal(true).exactOptional(),
  clearsTold: z.literal(true).exactOptional(),
  session: z.strictObject({ position: z.string().min(1), generation: z.int().positive() }).exactOptional(),
});

const standingSchema = z.strictObject({ format: z.literal(STANDING_FORMAT), join: keptSchema });

type Kept = z.infer<typeof keptSchema>;

/** Which standing join of this home a command id and a session are kept for. */
export type StandingFor = { readonly server: Server; readonly topology: string; readonly harness: Harness };

/** The folder of this home's standing joins, in the state folder itself, beside `report-in.json`. */
export function standingFolder(home: string): string {
  return join(home, "standing");
}

/**
 * The file of one standing join, named by a hash of its key, so a harness id,
 * which a harness may make of any characters, never makes a path.
 */
function standingFile(home: string, given: StandingFor): string {
  const name = createHash("sha256")
    .update(JSON.stringify(keyOf(given)))
    .digest("hex")
    .slice(0, 32);
  return join(standingFolder(home), `${name}.json`);
}

/** A standing join's keeping, with the session it sends as its own, if any. */
export type StandingKeeping = ReportInKeeping & { readonly own: OwnSession | undefined };

/**
 * The keeping of this home's standing join for `given`: its command id kept
 * per server, workspace, topology and harness id, with what report-in keeps
 * beside it, and its body carrying the session kept under that harness id,
 * read once here. A refusal forgets the id and what is beside it, and keeps
 * the session, since the server still judges whether it is this join's own.
 * A session is sent only when `opens` finds its state in the home: the server
 * would say a session whose state is gone is this join's own, and the run
 * would have nothing to go on with, whatever it was run again for (second
 * review). Sent nothing, the server judges the join by its own rules, which
 * give a seat back once the presence window has passed.
 */
export async function keptByHarness(
  home: string,
  given: StandingFor & {
    readonly invite: Secret<string>;
    readonly opens: (own: OwnSession) => Promise<boolean>;
  },
): Promise<StandingKeeping> {
  const kept = (await readKept(home, given))?.session;
  const own = kept !== undefined && (await given.opens(kept)) ? kept : undefined;
  const write = async (change: (found: Kept | undefined) => Kept | undefined): Promise<void> => {
    const changed = change(await readKept(home, given));
    if (changed === undefined) {
      await rm(standingFile(home, given), { force: true });
      return;
    }
    await writeKept(home, given, changed);
  };
  const withSession = (found: Kept | undefined): Pick<Kept, "session"> =>
    found?.session === undefined ? {} : { session: found.session };
  return {
    own,
    commandId: async (made): Promise<ReportInCommand> => {
      const found = await readKept(home, given);
      if (found?.commandId !== undefined) {
        const { commandId, position, afterRetired, clearsTold } = found;
        return {
          commandId,
          earlier: true,
          ...(position === undefined ? {} : { position }),
          ...(afterRetired === undefined ? {} : { afterRetired }),
          ...(clearsTold === undefined ? {} : { clearsTold }),
        };
      }
      await write((was) => ({ ...keyOf(given), commandId: made, ...withSession(was) }));
      return { commandId: made, earlier: false };
    },
    keep: async (commandId, kept: KeptBeside) =>
      await write((was) => ({ ...keyOf(given), commandId, ...kept, ...withSession(was) })),
    forget: async () =>
      await write((was) => (was?.session === undefined ? undefined : { ...keyOf(given), session: was.session })),
    body: (commandId) => standingReportInBody({ commandId, invite: given.invite, harness: given.harness, own }),
  };
}

/**
 * The keeping of a standing join that gives no harness id: nothing in the
 * home, the id only in the running command for its own retries, so two
 * conversations of such a harness never share an id or a seat.
 */
export function keptInCommand(invite: Secret<string>): StandingKeeping {
  let kept: ReportInCommand | undefined;
  return {
    own: undefined,
    commandId: async (made) => {
      kept ??= { commandId: made, earlier: false };
      return await Promise.resolve(kept);
    },
    keep: async (commandId, beside) => {
      kept = { commandId, earlier: false, ...beside };
      await Promise.resolve();
    },
    forget: async () => {
      kept = undefined;
      await Promise.resolve();
    },
    body: (commandId) => standingReportInBody({ commandId, invite, harness: undefined, own: undefined }),
  };
}

/**
 * Keeps the session a standing join got, the one the next join under the same
 * harness id sends, in place of its command id and what was beside it: the
 * join's answer was read, so the next join is a new command, which the server
 * judges by that session, rather than a replay of this one's outcome. Throws
 * as {@link keptByHarness}'s keeping does.
 */
export async function keepStandingSession(
  home: string,
  given: StandingFor & { readonly session: OwnSession },
): Promise<void> {
  await writeKept(home, given, { ...keyOf(given), session: given.session });
}

function keyOf(given: StandingFor): Pick<Kept, "server" | "workspace" | "topology" | "harness"> {
  return {
    server: given.server.base,
    workspace: given.server.workspace,
    topology: given.topology,
    harness: { variable: given.harness.variable, id: given.harness.id },
  };
}

// A file that does not read, or holds another key's join, is read as holding
// nothing: the id in it is lost, which costs a re-run its replay and its own
// seat until the presence window passes, and it is written over.
async function readKept(home: string, given: StandingFor): Promise<Kept | undefined> {
  let text: string;
  try {
    text = await readFile(standingFile(home, given), "utf8");
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = standingSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const kept = parsed.data.join;
  const key = keyOf(given);
  const same =
    kept.server === key.server &&
    kept.workspace === key.workspace &&
    kept.topology === key.topology &&
    kept.harness.variable === key.harness.variable &&
    kept.harness.id === key.harness.id;
  return same ? kept : undefined;
}

async function writeKept(home: string, given: StandingFor, kept: Kept): Promise<void> {
  // A home folder that already exists is left as it is, as the state's writer leaves it.
  await mkdir(standingFolder(home), { recursive: true, mode: 0o700 });
  await replaceFile(standingFile(home, given), `${JSON.stringify({ format: STANDING_FORMAT, join: kept }, null, 2)}\n`);
}
