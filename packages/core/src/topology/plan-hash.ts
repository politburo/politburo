import { z } from "zod";
import type { Brand } from "../brand/brand.ts";
import type { Position } from "../position/position.ts";
import type { PositionId } from "../position-id/position-id.ts";
import type { Duration } from "../time/time.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";

// The hash a plan gives and an apply may name: over the version the apply
// replaces, the document applied at that version and the new document, and
// of the consequences a plan reads, only those that change how an apply ends
// a key it removes. Open deliveries and a session bound to a key kept change
// with every message and every report-in, so a hash over them would make a
// plan stale within seconds; the two documents are what an apply decides
// from, so a hash over them goes stale when the apply would decide
// otherwise. The version alone does not name the applied document: two
// workspaces can each hold a version 1 of one topology, and when their
// documents differ a plan made in one must not guard an apply in the other.
// Where both hold the same document at the same version they share the hash,
// and the plan guards an apply in either, whose diff is the same. It covers
// the keys the apply terminates too (#259, 24 Dec 2026), since the same
// documents with other keys terminated end other sessions, and leaves them
// out when there are none, so a hash made before an apply could terminate is
// the same now. And it covers each key removed as the plan shows its ending
// (#259, 24 Dec 2026, the owners' ruling): a key removed drains when a
// session holds it and retires at once, its mail returned, when none does,
// so the hash names each one held; a key terminated ends the very session
// the plan showed, so for those it names the session's generation too. A
// session that binds, or is replaced, between the plan and the apply then
// makes the plan stale, and the owner reads it again. A drained key's
// generation is left out, since a drain is for whichever session is there.
// Left out when no key removed is held, as the keys terminated are. Not a
// secret: an owner reads it from a plan, which is where a client gets it.

/** A plan's hash: a SHA-256, as 64 lowercase hex digits. */
export type PlanHash = Brand<string, "PlanHash">;

/** A plan hash as a request or a stored refusal carries it. */
export const storedPlanHash: z.ZodType<PlanHash> = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((text) => text as PlanHash);

/** What a plan's hash covers: the version replaced, its document, the new one, the keys terminated and the keys removed a session holds. */
export type PlanHashed = {
  readonly baseVersion: number;
  /** The document applied at `baseVersion`; absent for a topology never applied. */
  readonly applied?: NormalisedTopology;
  readonly document: NormalisedTopology;
  /** The keys the apply terminates, as the topology resolves them, in its order of keys. */
  readonly terminated: readonly PositionKey[];
  /** The keys removed whose position a session holds, in the topology's order of keys (see {@link heldKeys}). */
  readonly held: readonly HeldKey[];
  /** The apply's drain limit; absent for none, which leaves the hash as it was before limits (#297). */
  readonly drainLimit?: Duration;
};

/** A key removed whose position a session holds; for a key terminated, with that session's generation. */
export type HeldKey = { readonly key: PositionKey; readonly generation?: number };

/**
 * The keys of `removed` whose position a session holds, as the hash covers
 * them, from each position read from its own stream: the generation only for
 * a key in `terminated`. Undefined when a position of `removed` was not read,
 * which only an apply whose read was overtaken meets, and the decision
 * refuses that first.
 */
export function heldKeys(
  removed: readonly { readonly key: PositionKey; readonly id: PositionId }[],
  terminated: readonly PositionKey[],
  positionOf: (id: PositionId) => Position | undefined,
): readonly HeldKey[] | undefined {
  const ending = new Set(terminated);
  const held: HeldKey[] = [];
  for (const { key, id } of removed) {
    const position = positionOf(id);
    if (position === undefined) return undefined;
    const { state } = position;
    if (state.status !== "bound") continue;
    held.push(ending.has(key) ? { key, generation: state.session.generation } : { key });
  }
  return held;
}

/**
 * The hash of applying `document` over `baseVersion`, whose document is
 * `applied`. Both documents are normalised, so each is built in one order and
 * its JSON text is one text for one topology, whatever order or spelling the
 * file had.
 */
export async function planHash({
  baseVersion,
  applied,
  document,
  terminated,
  held,
  drainLimit,
}: PlanHashed): Promise<PlanHash> {
  const text = JSON.stringify({
    baseVersion,
    ...(applied === undefined ? {} : { applied }),
    document,
    ...(terminated.length === 0 ? {} : { terminated }),
    ...(held.length === 0 ? {} : { held }),
    ...(drainLimit === undefined ? {} : { drainLimit }),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  // Two lowercase hex digits for each of the digest's 32 bytes: the form the parser checks.
  // The brand comes from the parser, so a digest's text meets the rule a request's does.
  return storedPlanHash.parse([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""));
}
