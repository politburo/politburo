import { Secret } from "@politburo/core";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";

/** The response header that tells the owner which version of the host answered (#375). */
export const HOST_VERSION_HEADER = "politburo-host-version";

// A release's version as npm writes it: three numbers, and a pre-release
// after a hyphen. No build metadata, which npm drops from a version.
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * The host's version to tell this request's caller, or nothing: the version
 * the deployment names (`HOST_VERSION`, which the published package's
 * settings set) when the request came from the owner. The deploy command
 * asks as the owner to learn what is deployed, not what it last deployed;
 * anyone else learns nothing of which version a server runs, so a stranger
 * cannot pick a release's known faults to aim at.
 *
 * It reads the request's headers alone, so the Worker asks before it calls
 * the object, and a fault here stores nothing. The owner is judged as the
 * object judges, so an owner token that cannot be used throws for a request
 * that presents one. A version set that is not a release's version throws
 * too, and only for the owner, as a fault in the deployment's set-up a
 * stranger cannot raise.
 */
export async function hostVersionFor(given: {
  readonly request: Request;
  readonly env: Cloudflare.Env;
}): Promise<string | undefined> {
  const { request, env } = given;
  const version = env.HOST_VERSION;
  if (version === undefined) return undefined;
  const identity = new OwnerIdentity({
    token: env.OWNER_TOKEN === undefined ? undefined : new Secret(env.OWNER_TOKEN),
    personId: env.OWNER_PERSON_ID,
  });
  if ((await identity.identify(request)).kind !== "person") return undefined;
  if (!VERSION.test(version)) throw new Error("HOST_VERSION is not a release's version: the owner cannot be told it");
  return version;
}

/** The answer with the version told in {@link HOST_VERSION_HEADER}, or the answer itself when there is none to tell. */
export function withHostVersion(answer: Response, version: string | undefined): Response {
  if (version === undefined) return answer;
  // A response from `fetch` may have headers that cannot change, so the answer is copied.
  const told = new Response(answer.body, answer);
  told.headers.set(HOST_VERSION_HEADER, version);
  return told;
}
