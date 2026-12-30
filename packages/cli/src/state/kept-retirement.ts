import { createHash } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { positionId } from "@politburo/core";
import { z } from "zod";
import type { Server } from "../configuration/configuration.ts";
import { isSessionId, retirementSessions } from "./kept-binding.ts";
import { isFileSystemError } from "./kept-heartbeat.ts";
import { isAbsent, readKeptFile, readKeptJson, replaceFile, type SessionState } from "./state.ts";

// One file per harness session and retired position. A match by one session
// must not extend another's lifetime. Never copy the state or its token.
const notice = z.strictObject({
  format: z.literal(1),
  server: z.string(),
  workspace: z.string(),
  position: z.string().refine((id) => positionId(id).ok),
  generation: z.int().positive(),
  session: z.string().refine(isSessionId),
  keptAt: z.int(),
});
const lifetime = 30 * 24 * 60 * 60 * 1000;
const digest = (...parts: readonly (string | number)[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Write before taking away any file beside the state. A partial retry writes the same names. */
export async function keepRetirementsForHooks(
  home: string,
  state: SessionState,
  now: number,
): Promise<string | undefined> {
  const sessions = await retirementSessions(home, state);
  if (typeof sessions === "string") return sessions;
  if (sessions.size === 0) return;
  const folder = join(home, "retirements");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const { server, workspace, position, generation } = state;
  for (const session of sessions) {
    const file = join(folder, `${digest(server, workspace, session)}-${digest(position, generation)}.json`);
    const record = { format: 1, server, workspace, position, generation, session, keptAt: now };
    await replaceFile(file, `${JSON.stringify(record)}\n`);
  }
  return undefined;
}

async function files(home: string): Promise<string[]> {
  try {
    return (await readdir(join(home, "retirements"))).filter((name) => /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name));
  } catch (error) {
    if (isAbsent(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR")) return [];
    throw error;
  }
}

/** The next successful report-in in this home removes notices past the inclusive bound. */
export async function pruneRetirements(home: string, now: number): Promise<void> {
  for (const name of await files(home)) {
    const file = join(home, "retirements", name);
    const read = await readKeptJson(file, notice);
    if (read !== undefined && now - read.keptAt > lifetime) await rm(file, { force: true });
  }
}

/** Only a matching hook refreshes a notice. A failed refresh still tells the session to stop. */
export async function retiredFor(
  home: string,
  server: Server,
  session: string,
  now: number,
): Promise<string[] | undefined> {
  const prefix = digest(server.base, server.workspace, session);
  const retired = new Set<string>();
  for (const name of await files(home)) {
    if (!name.startsWith(prefix)) continue;
    const file = join(home, "retirements", name);
    const result = await readKeptFile(file, notice);
    if (result.kind === "none") continue;
    // The prefix identifies this session even if the contents are damaged.
    if (result.kind !== "kept") return undefined;
    const read = result.value;
    if (read.session !== session || read.server !== server.base || read.workspace !== server.workspace)
      return undefined;
    retired.add(read.position);
    if (now > read.keptAt) {
      try {
        await replaceFile(file, `${JSON.stringify({ ...read, keptAt: now })}\n`);
      } catch (error) {
        if (!isFileSystemError(error)) throw error;
      }
    }
  }
  return [...retired].sort();
}
