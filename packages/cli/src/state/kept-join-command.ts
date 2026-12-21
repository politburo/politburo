import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isAbsent, replaceFile } from "./state.ts";

// The command id of a join with a role invite that has not yet ended. An
// invite is redeemed by several sessions, each under the command id its
// client gives, so join sends an id of its own, new for each session: a
// fixed one, as enrol sends for a code, would give every session the first
// one's position. The id is kept from before the call until the join ends,
// so a join run again after an answer that never arrived gives the same
// position back rather than taking a second. It is forgotten once the join
// is kept or refused, so the next session to join from this home takes a
// position of its own. Two joins at once from one home share it, and so one
// position: give each session its own state folder. It holds nothing secret.

/** The version of the file's shape. */
export const JOIN_COMMAND_FORMAT: 1 = 1;

const joinCommandSchema = z.strictObject({
  format: z.literal(JOIN_COMMAND_FORMAT),
  commandId: z.string().min(1),
});

/** The file, in the state folder itself, beside `joined.json`, where no position's state is looked for. */
export function joinCommandFile(home: string): string {
  return join(home, "join-command.json");
}

/**
 * The command id of the join under way from this home: the one kept, or
 * `made` kept in its place when there is none or it does not read. Throws
 * when the file cannot be read or written, since a join sent under an id
 * that is not kept would take a second position on a re-run.
 */
export async function joinCommandId(home: string, made: string): Promise<string> {
  const file = joinCommandFile(home);
  let text: string | undefined;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
  if (text !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    const parsed = joinCommandSchema.safeParse(value);
    if (parsed.success) return parsed.data.commandId;
  }
  // A home folder that already exists is left as it is, as the state's writer leaves it.
  await mkdir(home, { recursive: true, mode: 0o700 });
  await replaceFile(file, `${JSON.stringify({ format: JOIN_COMMAND_FORMAT, commandId: made }, null, 2)}\n`);
  return made;
}

/** Forgets the join under way: the next join from this home is a new session's. */
export async function forgetJoinCommand(home: string): Promise<void> {
  await rm(joinCommandFile(home), { force: true });
}
