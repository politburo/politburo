import { type ListedPositionsAnswer, listedPositionsAnswer } from "@politburo/core";
import { parseOptions } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { Io } from "../io/io.ts";
import { visibleJson, visibleLine } from "../visible/visible.ts";
import { when } from "./issue-code.ts";
import { openOwner, topologyFrom } from "./owner.ts";

// `politburo positions --as-person`: an owner lists a topology's positions,
// each with its binding, when its session was last heard from and whether it
// is present, as the server judged it at its own time. It pages through
// `list_positions` from the start, up to a bound. Only a person may list them
// so far: a session's roster waits for the directory.

const OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
  "as-person": { type: "boolean" },
  topology: { type: "string" },
} as const;

/**
 * The most pages one run lists: ten of at most 100 positions. It stops
 * sooner at a page that says no more follow; at the bound it says more may.
 */
export const POSITIONS_PAGES_MAX = 10;

type Position = ListedPositionsAnswer["positions"][number];

export async function positions(io: Io, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptions(args, OPTIONS);
  const json = options.ok ? options.value.json === true : args.includes("--json");
  if (!options.ok) return failUsage(io, { json, message: options.error.message });
  const values = options.value;
  if (values["as-person"] !== true) {
    return failUsage(io, {
      json,
      message:
        "positions lists a topology's positions for an owner: run it with --as-person. A session's roster is not built yet.",
    });
  }
  const topology = topologyFrom(io, values.topology);
  if (!topology.ok) return failUsage(io, { json, message: topology.error.message });
  const owner = await openOwner(io, values);
  if (!owner.ok) return failUsage(io, { json, message: owner.error.message });

  const listed: Position[] = [];
  let next = 0;
  let more = false;
  for (let pages = 1; ; pages += 1) {
    const result = await callRetrying(
      {
        server: owner.value.server,
        operation: "list_positions",
        body: { topology: topology.value, after: next },
        credential: owner.value.credential,
        answer: listedPositionsAnswer,
      },
      io.sleep,
    );
    if (result.kind !== "ok") return failCall(io, { json, failure: result, caller: "person" });
    listed.push(...result.value.positions);
    next = result.value.next;
    if (!result.value.more) break;
    if (pages === POSITIONS_PAGES_MAX) {
      more = true;
      break;
    }
  }

  const now = io.now();
  io.stdout(
    json
      ? `${visibleJson({ positions: listed, next, more })}\n`
      : listed.map((position) => `${lineOf(position, now)}\n`).join(""),
  );
  if (more && !json) {
    io.stderr(
      `politburo: more positions may follow: positions stops after ${POSITIONS_PAGES_MAX} pages of the server's.\n`,
    );
  }
  return EXIT.ok;
}

// One position: key, team, role and id, each with its control characters
// shown, since they are text from the server; then its binding, presence
// and when it was last heard from.
function lineOf(position: Position, now: number): string {
  const named = [position.key, `team ${position.team}`, `role ${position.role}`, `id ${position.id}`].map(visibleLine);
  const bound = position.generation === undefined ? "unbound" : `generation ${position.generation}`;
  const present = position.present ? "present" : "not present";
  const heard =
    position.lastHeardAt === undefined
      ? "never heard from"
      : `last heard ${age(now - position.lastHeardAt)} ago at ${when(position.lastHeardAt)}`;
  return [...named, bound, present, heard].join("  ");
}

/**
 * A time since, in whole seconds under two minutes, minutes under two hours,
 * hours under two days, and days after. Never negative: the server's clock
 * may be a little ahead of this one, so a contact can seem to come from the
 * future.
 */
export function age(milliseconds: number): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
