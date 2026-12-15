import type { Brand } from "../brand/brand.ts";
import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";

// The names a topology file gives, and the paths and keys made from them. A
// name follows the id syntax. A path or a key is made only from names that
// were already parsed, so it needs no check of its own: that is why its brand
// is applied here, in a file on the type-assertion allow-list.

export type TopologyName = Id<"TopologyName">;
export const topologyName: IdConstructor<"TopologyName"> = idConstructor("TopologyName");

export type TeamName = Id<"TeamName">;
export const teamName: IdConstructor<"TeamName"> = idConstructor("TeamName");

export type PositionName = Id<"PositionName">;
export const positionName: IdConstructor<"PositionName"> = idConstructor("PositionName");

export type RoleName = Id<"RoleName">;
export const roleName: IdConstructor<"RoleName"> = idConstructor("RoleName");

/** A team's identity: the names from the root down to it, joined by "/", such as `payments/api`. */
export type TeamPath = Brand<string, "TeamPath">;

/** The last part of a position's key: its entry's name, numbered when the entry has a count. */
export type PositionSegment = Brand<string, "PositionSegment">;

/** A position's identity in the file: its team's path, "/" and its segment, such as `payments/workers-2`. */
export type PositionKey = Brand<string, "PositionKey">;

/** The path of a team named `name` under `parent`, or at the root when there is no parent. */
export function teamPath(parent: TeamPath | undefined, name: TeamName): TeamPath {
  return (parent === undefined ? name : `${parent}/${name}`) as TeamPath;
}

/**
 * The segments an entry gives: its name alone without a count, and `name-1`
 * to `name-N` with one, even when N is 1, so raising a count renames nothing.
 */
export function positionSegments(name: PositionName, count: number | undefined): readonly PositionSegment[] {
  if (count === undefined) return [`${name}` as PositionSegment];
  return Array.from({ length: count }, (_, index) => `${name}-${index + 1}` as PositionSegment);
}

export function positionKey(team: TeamPath, segment: PositionSegment): PositionKey {
  return `${team}/${segment}` as PositionKey;
}
