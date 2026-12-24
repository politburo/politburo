import { z } from "zod";
import type { Brand } from "../brand/brand.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";

// The hash a plan gives and an apply may name: over the version the apply
// replaces, the document applied at that version and the new document, never
// over the consequences a plan reads. Sessions bound and mail outstanding
// change with every message, so a hash over them would make a plan stale
// within seconds; the two documents are what an apply decides from, so a hash
// over them goes stale exactly when the apply would decide otherwise. The
// version alone does not name the applied document: two workspaces can each
// hold a version 1 of one topology, and when their documents differ a plan
// made in one must not guard an apply in the other. Where both hold the same
// document at the same version they share the hash, and the plan guards an
// apply in either, whose diff is the same. It covers the keys the apply
// terminates too (#259, 24 Dec 2026), since the same documents with other
// keys terminated end other sessions, and leaves them out when there are
// none, so a hash made before an apply could terminate is the same now. Not
// a secret: an owner reads it from a plan, which is where a client gets it.

/** A plan's hash: a SHA-256, as 64 lowercase hex digits. */
export type PlanHash = Brand<string, "PlanHash">;

/** A plan hash as a request or a stored refusal carries it. */
export const storedPlanHash: z.ZodType<PlanHash> = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((text) => text as PlanHash);

/** What a plan's hash covers: the version replaced, its document, the new one and the keys terminated. */
export type PlanHashed = {
  readonly baseVersion: number;
  /** The document applied at `baseVersion`; absent for a topology never applied. */
  readonly applied?: NormalisedTopology;
  readonly document: NormalisedTopology;
  /** The keys the apply terminates, as the topology resolves them, in its order of keys. */
  readonly terminated: readonly PositionKey[];
};

/**
 * The hash of applying `document` over `baseVersion`, whose document is
 * `applied`. Both documents are normalised, so each is built in one order and
 * its JSON text is one text for one topology, whatever order or spelling the
 * file had.
 */
export async function planHash({ baseVersion, applied, document, terminated }: PlanHashed): Promise<PlanHash> {
  const text = JSON.stringify({
    baseVersion,
    ...(applied === undefined ? {} : { applied }),
    document,
    ...(terminated.length === 0 ? {} : { terminated }),
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  // Two lowercase hex digits for each of the digest's 32 bytes: the form the parser checks.
  // The brand comes from the parser, so a digest's text meets the rule a request's does.
  return storedPlanHash.parse([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""));
}
