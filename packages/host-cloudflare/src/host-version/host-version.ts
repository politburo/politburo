import { Secret } from "@politburo/core";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";

/** The response header that tells the owner which version of the host answered (#375). */
export const HOST_VERSION_HEADER = "politburo-host-version";

// A release's version as npm writes it: three numbers, and a pre-release
// after a hyphen, whose parts that are numbers have no leading zero, as
// SemVer requires. No build metadata, which npm drops from a version.
const PRE_RELEASE_PART = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const VERSION = new RegExp(
  String.raw`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-${PRE_RELEASE_PART}(?:\.${PRE_RELEASE_PART})*)?$`,
);

/** The longest version npm's `semver` reads. */
const VERSION_MAX_LENGTH = 256;

/** Whether the text is a release's version as npm writes it, a subset of what npm reads (which also takes a leading `v` and build metadata): within npm's length, and each number a safe integer, as `semver` requires and the CLI's `exactVersion` checks. */
function releaseVersion(text: string): boolean {
  if (text.length > VERSION_MAX_LENGTH) return false;
  const matched = VERSION.exec(text);
  if (matched === null) return false;
  return matched.slice(1, 4).every((part) => part !== undefined && Number(part) <= Number.MAX_SAFE_INTEGER);
}

/**
 * The host's version to tell this request's caller, or nothing: the version
 * the deployment names (`HOST_VERSION`, which a published package's
 * settings will set, #375) when the request came from the owner. Only the
 * owner is told, so a tool the owner runs can learn what is deployed from
 * the server itself; anyone else learns nothing of which version a server
 * runs, so a stranger cannot pick a release's known faults to aim at.
 *
 * It reads the request's headers alone, so the Worker asks before it calls
 * the object, and a fault here stores nothing. The owner is judged as the
 * object judges. An owner set-up that cannot identify anyone tells nobody,
 * and the request goes on to be answered as it was before there was a
 * version to tell: the object reports that fault on the routes that ask who
 * the caller is, and a stranger's request elsewhere stays the 404 or the
 * answer it was. A version set that is not a release's version throws, and
 * only for the owner, as a fault in the deployment's set-up a stranger
 * cannot raise.
 *
 * The object judges the owner again from the same settings: two digests
 * more per owner request, which is cheap, and keeps the Worker and the
 * object from sharing what one judged. The time this takes falls before the
 * Worker calls the object, so it is no part of a held receive's wait.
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
  // A set-up that identifies nobody tells nobody; the object meets the same fault where it asks (see above).
  if (!identity.setUp().ok) return undefined;
  const caller = await identity.identify(request);
  if (caller.kind !== "person") return undefined;
  if (!releaseVersion(version)) throw new Error("HOST_VERSION is not a release's version: the owner cannot be told it");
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
