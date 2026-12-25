// A release's version as npm writes it: three numbers, and a pre-release
// after a hyphen, whose parts that are numbers have no leading zero, as
// SemVer requires. No build metadata, which npm drops from a version.
const PRE_RELEASE_PART = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const VERSION = new RegExp(
  String.raw`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-${PRE_RELEASE_PART}(?:\.${PRE_RELEASE_PART})*)?$`,
);

/** The longest version npm's `semver` reads. */
const VERSION_MAX_LENGTH = 256;

/** Whether `version` is a release's version as npm writes it, a subset of what npm reads (which also takes a leading `v` and build metadata), the one form the owner is told (#375, step 1) and a package is built for (step 2): within npm's length, and each number a safe integer, as `semver` requires and the CLI's `exactVersion` checks. It has no import, so the host's tools, which run in Node, read it without the Workers types. */
export function isReleaseVersion(version: string): boolean {
  if (version.length > VERSION_MAX_LENGTH) return false;
  const matched = VERSION.exec(version);
  if (matched === null) return false;
  return matched.slice(1, 4).every((part) => part !== undefined && Number(part) <= Number.MAX_SAFE_INTEGER);
}
