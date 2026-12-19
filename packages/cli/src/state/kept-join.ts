import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "@politburo/core";
import { z } from "zod";
import { isAbsent, replaceFile } from "./state.ts";

// Where `join` reported in: the server, workspace and topology its invite
// named, kept so a session that joined from a paste, with nothing set in its
// environment, still finds its state on every later command. The environment
// and the flags come first, as they always have; this is read only for what
// they leave unset. It names no position, so a home where several sessions
// joined one workspace still asks which is meant, and it holds nothing
// secret: the invite's code is not kept, and the tokens stay in the state.

/** The version of the file's shape. */
export const JOINED_FORMAT: 1 = 1;

/** What the file holds. */
export type Joined = {
  readonly format: typeof JOINED_FORMAT;
  readonly server: string;
  readonly workspace: string;
  readonly topology: string;
};

const joinedSchema: z.ZodType<Joined> = z.strictObject({
  format: z.literal(JOINED_FORMAT),
  server: z.string().min(1),
  workspace: z.string().min(1),
  topology: z.string().min(1),
});

/** The file, in the state folder itself: one per home, the last `join`'s. */
export function joinedFile(home: string): string {
  return join(home, "joined.json");
}

/** Keeps where the session joined, in place of the last `join`'s, readable by its user alone. */
export async function writeJoined(home: string, joined: Joined): Promise<void> {
  // The store never writes what it could not read back.
  if (!joinedSchema.safeParse(joined).success) throw new Error("Where the session joined does not read as such");
  // A home folder that already exists is left as it is, as the state's writer leaves it.
  await mkdir(home, { recursive: true, mode: 0o700 });
  await replaceFile(joinedFile(home), `${JSON.stringify(joined, null, 2)}\n`);
}

/** Reads where the last `join` reported in: `joined_absent` when no `join` ran here, `joined_unreadable` when the file does not read. */
export async function readJoined(
  home: string,
): Promise<Result<Joined, { readonly code: "joined_absent" | "joined_unreadable"; readonly file: string }>> {
  const file = joinedFile(home);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return err({ code: isAbsent(error) ? "joined_absent" : "joined_unreadable", file });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return err({ code: "joined_unreadable", file });
  }
  const parsed = joinedSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err({ code: "joined_unreadable", file });
}
