import { isOwnerRequest } from "../owner-identity/owner-identity.ts";

/** The response header that tells the owner the deployment's configuration lacks the directory's class (#420). */
export const DIRECTORY_HEADER = "politburo-directory";

/** The value of {@link DIRECTORY_HEADER}: the one thing it says. */
export const DIRECTORY_MISSING = "missing";

/**
 * Whether to tell this request's caller that the deployment has no
 * directory: true when the Worker was given no `DIRECTORY` binding and the
 * request comes from the owner. Such a deployment works as it did before
 * there was a directory (the owners' ruling on #420, 26 Dec 2026), so
 * nothing else shows it; the owner learns it from the smoke run, which reads
 * this header, and not from a guest who cannot sign in once person tokens
 * come. Only the owner is told, as only the owner is told the host's
 * version, so a stranger learns nothing of how a deployment is set up.
 *
 * A deployment that has the binding reads no credential here, so the owner's
 * request costs nothing more. An owner set-up that cannot identify anyone
 * tells nobody, as `hostVersionFor` does.
 */
export async function directoryMissingFor(given: {
  readonly request: Request;
  readonly env: Cloudflare.Env;
}): Promise<boolean> {
  if (given.env.DIRECTORY !== undefined) return false;
  return isOwnerRequest(given);
}

/** The answer with {@link DIRECTORY_HEADER} set, or the answer itself when there is nothing to tell. */
export function withDirectoryMissing(answer: Response, missing: boolean): Response {
  if (!missing) return answer;
  // A response from `fetch` may have headers that cannot change, so the answer is copied.
  const told = new Response(answer.body, answer);
  told.headers.set(DIRECTORY_HEADER, DIRECTORY_MISSING);
  return told;
}
