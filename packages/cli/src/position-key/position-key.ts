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
  | {
      readonly kind: "refused";
      readonly code: KeyRefusal;
      readonly message: string;
      /** The id of the retired position a key named, which a command that acts on a retired one is given. */
      readonly retired?: PositionId;
    };

/** Why a key names no position the command may name. */
export type KeyRefusal = "position_key_unknown" | "position_key_retired" | "position_key_not_looked_up";

/**
 * The ids of the keys given, from one read of the caller's list of positions,
 * however many keys there are. A session's list holds only the positions it
 * may address, so a key it may not address reads as unknown and the answer
 * never says whether such a key exists. An owner's list keeps a retired row
 * until a later position of its key has one; a key that only such a row holds
 * is refused, not looked up to the retired id, and the refusal carries that
 * id for a command that acts on a retired position, as `end-drain` does.
 *
 * A refusal repeats a key only when the caller's list shows it: a value no
 * row holds may be a secret pasted in the wrong place, which often holds a
 * slash, and is never printed back.
 */
export async function lookUpKeys(
  io: PrintingIo,
  given: {
    readonly server: Server;
    readonly credential: Parameters<typeof callRetrying>[0]["credential"];
    readonly topology: TopologyName;
    readonly keys: readonly string[];
    /** Who looks, which names the command that lists what it may name. */
    readonly caller: "session" | "person";
    /**
     * The session's own position, which the command printed names, since a
     * home that keeps several sessions needs it to list theirs.
     */
    readonly session?: PositionId | undefined;
  },
): Promise<KeyLookup> {
  const { server, credential, topology, keys, caller, session } = given;
  const ids = new Map<string, PositionId>();
  const retired = new Map<string, { readonly version: number; readonly id: PositionId }>();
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
          "This server cannot list positions, so a key cannot be looked up on it: give the position's id instead, or check the workspace's name, that something is applied there and that you hold a role there, since a server answers so for a workspace it does not show you, and that POLITBURO_URL is the server's base URL, without /w/<workspace>, since a URL that names no Politburo server is answered the same way.",
      };
    }
    if (result.kind !== "ok") return { kind: "failed", failure: result };
    for (const position of result.value.positions) {
      if (!wanted.has(position.key)) continue;
      const id = positionId(position.id);
      // The server's list gave a row whose id no request may carry: a server that is wrong, not a key unknown.
      if (!id.ok)
        return {
          kind: "failed",
          failure: { kind: "fault", status: 200, reason: "a listed position's id is not an id" },
        };
      if (position.retiredIn !== undefined) {
        retired.set(position.key, { version: position.retiredIn, id: id.value });
        continue;
      }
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
    const gone = retired.get(key);
    if (gone !== undefined) {
      return {
        kind: "refused",
        code: "position_key_retired",
        message: `The position with the key ${visibleLine(key)} was retired at topology version ${gone.version}, and no position holds the key now.`,
        retired: gone.id,
      };
    }
    // The key is not repeated: no row holds it, so it may be a secret pasted in the wrong place.
    // The command printed runs as given: an owner has just named the topology, and a session its own position.
    const listing =
      caller === "person"
        ? `${io.cli} positions --as-person --topology ${visibleLine(topology)} lists them`
        : `${io.cli} positions${session === undefined ? "" : ` --position ${session}`} lists those you may`;
    const among = caller === "person" ? "of the topology" : "you may address";
    return {
      kind: "refused",
      code: "position_key_unknown",
      message: more
        ? `No position in the first ${POSITION_KEY_PAGES_MAX} pages of the positions ${among} has that key: give the position's id instead.`
        : `No position ${among} has that key: ${listing}.`,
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
