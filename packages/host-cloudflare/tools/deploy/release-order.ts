import { isReleaseVersion } from "../../src/release-version/release-version.ts";

/**
 * Orders two release versions by SemVer's precedence: below zero when `a`
 * comes before `b`, zero when they are the same, above zero after. A
 * pre-release comes before its release, and pre-release parts compare one by
 * one, numbers by value and below any word, words by their ASCII order, a
 * shorter list first when it is the start of the longer. Throws on a version
 * `isReleaseVersion` refuses, since the deploy command reads only versions
 * it checked.
 */
export function compareReleaseVersions(a: string, b: string): number {
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    const order = compareNumbers(left.numbers[index] ?? 0n, right.numbers[index] ?? 0n);
    if (order !== 0) return order;
  }
  if (left.pre.length === 0 || right.pre.length === 0) return right.pre.length - left.pre.length;
  for (let index = 0; index < Math.min(left.pre.length, right.pre.length); index += 1) {
    const order = comparePart(left.pre[index] ?? "", right.pre[index] ?? "");
    if (order !== 0) return order;
  }
  return left.pre.length - right.pre.length;
}

function parts(version: string): { readonly numbers: readonly bigint[]; readonly pre: readonly string[] } {
  if (!isReleaseVersion(version)) throw new Error(`${JSON.stringify(version)} is not a release version`);
  const hyphen = version.indexOf("-");
  const release = hyphen === -1 ? version : version.slice(0, hyphen);
  return {
    numbers: release.split(".").map((part) => BigInt(part)),
    pre: hyphen === -1 ? [] : version.slice(hyphen + 1).split("."),
  };
}

const NUMBER = /^\d+$/;

function comparePart(a: string, b: string): number {
  const [aNumber, bNumber] = [NUMBER.test(a), NUMBER.test(b)];
  if (aNumber && bNumber) return compareNumbers(BigInt(a), BigInt(b));
  if (aNumber !== bNumber) return aNumber ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumbers(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
