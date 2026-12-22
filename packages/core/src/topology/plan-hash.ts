import { z } from "zod";
import type { Brand } from "../brand/brand.ts";
import type { NormalisedTopology } from "../topology-document/topology-document.ts";

// The hash a plan gives and an apply may name: over the version the apply
// replaces and the normalised document, never over the consequences a plan
// reads. Sessions bound and mail outstanding change with every message, so a
// hash over them would make a plan stale within seconds; the base version and
// the document are what an apply decides from, so a hash over them goes stale
// exactly when the apply would decide otherwise. Not a secret: anyone who
// holds the document and the version can make it.

/** A plan's hash: a SHA-256, as 64 lowercase hex digits. */
export type PlanHash = Brand<string, "PlanHash">;

/** A plan hash as a request or a stored refusal carries it. */
export const storedPlanHash: z.ZodType<PlanHash> = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((text) => text as PlanHash);

/**
 * The hash of applying `document` over `baseVersion`. The document is
 * normalised, so it is built in one order and its JSON text is one text for
 * one topology, whatever order or spelling the file had.
 */
export async function planHash(baseVersion: number, document: NormalisedTopology): Promise<PlanHash> {
  const text = JSON.stringify({ baseVersion, document });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  // Two lowercase hex digits for each of the digest's 32 bytes: the form the parser checks.
  // The brand comes from the parser, so a digest's text meets the rule a request's does.
  return storedPlanHash.parse([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""));
}
