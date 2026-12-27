import { z } from "zod";
import type { LimitRaiseRefusal } from "../send-limit/send-limit.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import { normaliseTopology, type TopologyIssue } from "../topology-document/topology-document.ts";
import { type ApplyTopology, type IssueCode, issueCode, type TopologyError, topologyError } from "./topology.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * An apply's refusal as the operation answers it: as its decision gave it,
 * or, to a retry under the same command id whose document or keys to
 * terminate no longer give what was kept (#413, 26 Dec 2026), the document's
 * faults by their codes alone, or the refusal of a key with no key. The
 * CLI's retry sends the same file and keys under the same id, so it is given
 * the paths and the key.
 */
export type ApplyRefusal =
  | TopologyError
  | { readonly code: "topology_invalid"; readonly issues: readonly [IssueCode, ...IssueCode[]] }
  | { readonly code: "topology_terminate_not_removed" }
  /** Judged before the command and stored nowhere (#470), so only a try with no outcome stored is answered it. */
  | LimitRaiseRefusal;

/**
 * `topology_invalid` as an apply keeps it since #413 (26 Dec 2026): each
 * fault's code, and in place of their paths, which are the owner's own
 * document, the SHA-256 of `issues:` and the faults as JSON, in hex.
 */
type KeptInvalid = {
  readonly code: "topology_invalid";
  readonly issues: readonly [IssueCode, ...IssueCode[]];
  readonly issuesDigest: string;
};

/**
 * `topology_terminate_not_removed` as an apply keeps it since #413: in place
 * of the key named, which nothing checked, the SHA-256 of `key:<key>`, in hex.
 */
type KeptTerminate = { readonly code: "topology_terminate_not_removed"; readonly keyDigest: string };

/**
 * An apply's refusal as `command_outcomes` keeps it: as it is answered, but
 * for the two that keep a digest of what the request gave. One stored before
 * #413 keeps the faults' paths or the key, and reads as it is answered.
 */
export type StoredApplyRefusal = TopologyError | KeptInvalid | KeptTerminate;

const invalidByCodes = z.tuple([issueCode], issueCode);

export const storedApplyRefusal: z.ZodType<StoredApplyRefusal> = z.union([
  topologyError,
  z.strictObject({
    code: z.literal("topology_invalid"),
    issues: invalidByCodes,
    issuesDigest: digest,
  }),
  z.strictObject({ code: z.literal("topology_terminate_not_removed"), keyDigest: digest }),
]);

// Over the faults as the decision gave them, each with its path.
function issuesDigestOf(issues: readonly TopologyIssue[]): Promise<string> {
  return sha256Hex(`issues:${JSON.stringify(issues)}`);
}

function keyDigestOf(key: string): Promise<string> {
  return sha256Hex(`key:${key}`);
}

/** What an apply keeps of a refusal its decision gave: a digest of the paths or the key named. */
export async function keptOf(refusal: TopologyError): Promise<StoredApplyRefusal> {
  if (refusal.code === "topology_invalid") {
    const [first, ...rest] = refusal.issues;
    // Only the decision's own faults come here, every one with its path.
    const withPaths = refusal.issues.flatMap((issue) => ("path" in issue ? [issue] : []));
    if (withPaths.length !== refusal.issues.length)
      throw new Error("An apply was refused with faults that have no path");
    return {
      code: refusal.code,
      issues: [{ code: first.code }, ...rest.map(({ code }) => ({ code }))],
      issuesDigest: await issuesDigestOf(withPaths),
    };
  }
  if (refusal.code === "topology_terminate_not_removed") {
    return { code: refusal.code, keyDigest: await keyDigestOf(refusal.key) };
  }
  return refusal;
}

/**
 * The answer to a refusal an apply kept, for the command answered: the paths
 * or the key made again from the command's own document or keys, when they
 * give the digest kept, which a retry of the same command does; otherwise
 * the codes alone. A refusal stored before #413 is answered as it was kept.
 */
export async function answerOf(
  stored: StoredApplyRefusal,
  command: Pick<ApplyTopology, "document" | "terminate">,
): Promise<ApplyRefusal> {
  if ("issuesDigest" in stored) {
    const document = normaliseTopology(command.document);
    if (!document.ok && (await issuesDigestOf(document.error.issues)) === stored.issuesDigest) return document.error;
    return { code: stored.code, issues: stored.issues };
  }
  if ("keyDigest" in stored) {
    const { terminate } = command;
    // One after another, as the digests are asynchronous.
    for (const key of terminate === undefined || terminate === "removed" ? [] : terminate) {
      if ((await keyDigestOf(key)) === stored.keyDigest) return { code: stored.code, key };
    }
    return { code: stored.code };
  }
  return stored;
}
