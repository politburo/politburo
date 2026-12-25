import { listedPositionsAnswer, type PositionId, positionId, type TopologyName } from "@politburo/core";
import { callRetrying } from "../client/client.ts";
import type { Server } from "../configuration/configuration.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import type { CallFailure } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { visibleLine } from "../visible/visible.ts";

// A position named by its key, `<team path>/<segment>`, where a command takes
// its id (25 Dec 2026, the owners' ruling on #374). The CLI turns the key into
// the id from the caller's own list of positions, `list_positions`, before it
// builds its request, so every request is one a server already takes, and a
// retry of a request carries the id looked up at its start: a key removed and
// added back between the lookup and the call names the retired id, which the
// server refuses, never the new position.

/**
 * The longest key read: a key can run past an id's 64 characters (eight team
 * names of 64 and a numbered segment come to about 590), and a bound keeps a
 * pasted text from being compared with every row.
 */
export const POSITION_KEY_MAX_LENGTH = 1024;

/** The most pages one lookup reads, as `positions` does: ten of at most 100 positions. */
export const POSITION_KEY_PAGES_MAX = 10;

/** Whether a command's value is a key: an id never holds a slash, and every key does. */
export function isPositionKey(given: string): boolean {
  return given.includes("/");
}

/** What a lookup of the keys a command was given came to. */
export type KeyLookup =
  | { readonly kind: "found"; readonly ids: ReadonlyMap<string, PositionId> }
  | { readonly kind: "failed"; readonly failure: CallFailure }
  | { readonly kind: "refused"; readonly code: KeyRefusal; readonly message: string };

/** Why a key names no position the command may name. */
export type KeyRefusal = "position_key_unknown" | "position_key_retired" | "position_key_not_looked_up";

/**
 * The ids of the keys given, from one read of the caller's list of positions,
 * however many keys there are. A session's list holds only the positions it
 * may address, so a key it may not address reads as unknown and the answer
 * never says whether such a key exists. An owner's list keeps a retired row
 * until a later position of its key has one; a key that only such a row holds
 * is refused, not looked up to the retired id.
 */
export async function lookUpKeys(
  io: PrintingIo,
  given: {
    readonly server: Server;
    readonly credential: Parameters<typeof callRetrying>[0]["credential"];
    readonly topology: TopologyName;
    readonly keys: readonly string[];
  },
): Promise<KeyLookup> {
  const { server, credential, topology, keys } = given;
  const ids = new Map<string, PositionId>();
  const retired = new Map<string, number>();
  const wanted = new Set(keys);
  let after = 0;
  let more = false;
  for (let pages = 1; wanted.size > ids.size; pages += 1) {
    const result = await callRetrying(
      { server, operation: "list_positions", body: { topology, after }, credential, answer: listedPositionsAnswer },
      io.sleep,
    );
    if (result.kind === "refused" && result.code === "route_unknown") {
      return {
        kind: "refused",
        code: "position_key_not_looked_up",
        message:
          "This server cannot list positions, so a key cannot be looked up on it: give the position's id instead.",
      };
    }
    if (result.kind !== "ok") return { kind: "failed", failure: result };
    for (const position of result.value.positions) {
      if (!wanted.has(position.key)) continue;
      if (position.retiredIn !== undefined) {
        retired.set(position.key, position.retiredIn);
        continue;
      }
      const id = positionId(position.id);
      // The server's list gave a row whose id no request may carry: a server that is wrong, not a key unknown.
      if (!id.ok)
        return {
          kind: "failed",
          failure: { kind: "fault", status: 200, reason: "a listed position's id is not an id" },
        };
      ids.set(position.key, id.value);
    }
    after = result.value.next;
    if (!result.value.more) break;
    if (pages === POSITION_KEY_PAGES_MAX) {
      more = true;
      break;
    }
  }
  for (const key of keys) {
    if (ids.has(key)) continue;
    const version = retired.get(key);
    if (version !== undefined) {
      return {
        kind: "refused",
        code: "position_key_retired",
        message: `The position with the key ${visibleLine(key)} was retired at topology version ${version}, and no position holds the key now.`,
      };
    }
    return {
      kind: "refused",
      code: "position_key_unknown",
      message: more
        ? `No position in the first ${POSITION_KEY_PAGES_MAX} pages you may address has the key ${visibleLine(key)}: give the position's id instead.`
        : `No position you may address has the key ${visibleLine(key)}: positions lists those you may.`,
    };
  }
  return { kind: "found", ids };
}

/** Ends a command whose key named no position, on standard error, as a refusal. */
export function failKey(
  io: PrintingIo,
  given: { readonly json: boolean; readonly code: KeyRefusal; readonly message: string },
): ExitCode {
  const { json, code, message } = given;
  io.stderr(json ? `${JSON.stringify({ error: { code, message } })}\n` : `politburo: ${message}\n`);
  return EXIT.refused;
}
