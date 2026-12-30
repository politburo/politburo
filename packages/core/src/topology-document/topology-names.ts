import type { Brand } from "../brand/brand.ts";
import { type Id, type IdConstructor, idConstructor } from "../id/id.ts";
import { err, ok, type Result } from "../result/result.ts";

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

/** A group's identity in the file: its team's path, "/" and its entry's name, such as `politburo/builders`. */
export type GroupKey = Brand<string, "GroupKey">;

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

// A path or a key read back from storage was made by the functions above, so
// it is checked for its syntax alone: names in the id syntax joined by "/".
// The parts that make it a team or a position of one document are the
// document's to hold, not the string's.

/** A stored team path: one or more names in the id syntax, joined by "/". */
export function parseTeamPath(input: string): Result<TeamPath, { readonly code: "team_path_malformed" }> {
  const names = input.split("/");
  if (!names.every((name) => teamName(name).ok)) return err({ code: "team_path_malformed" });
  return ok(input as TeamPath);
}

/**
 * A stored position key: a team path, "/" and a segment. The segment is a
 * position name, or one followed by `-N`, which can run past the id's length
 * limit: a name of 64 characters with a count gives a longer segment. A
 * group's position has the group's entry name, a dot and the name drawn at
 * its join, each a name in the id syntax, such as `politburo/builders.maple-otter`.
 * No name in the id syntax holds a dot, so that key can never meet one the
 * file makes.
 */
export function parsePositionKey(input: string): Result<PositionKey, { readonly code: "position_key_malformed" }> {
  const names = input.split("/");
  const segment = names.pop();
  if (segment === undefined || names.length === 0 || !names.every((name) => teamName(name).ok)) {
    return err({ code: "position_key_malformed" });
  }
  const numbered = /^(.+)-[1-9][0-9]*$/.exec(segment)?.[1];
  const parts = segment.split(".");
  const joined = parts.length === 2 && parts.every((part) => positionName(part).ok);
  const named = positionName(segment).ok || (numbered !== undefined && positionName(numbered).ok) || joined;
  if (!named) return err({ code: "position_key_malformed" });
  return ok(input as PositionKey);
}

/** A stored group key: a team path, "/" and the group's entry name, with no count and no drawn name. */
export function parseGroupKey(input: string): Result<GroupKey, { readonly code: "group_key_malformed" }> {
  const names = input.split("/");
  const entry = names.pop();
  if (entry === undefined || names.length === 0 || !names.every((name) => teamName(name).ok)) {
    return err({ code: "group_key_malformed" });
  }
  if (!positionName(entry).ok) return err({ code: "group_key_malformed" });
  return ok(input as GroupKey);
}

/** The key of the position a join to `group` opened under the drawn `name`. */
export function groupPositionKey(group: GroupKey, name: PositionName): PositionKey {
  return `${group}.${name}` as PositionKey;
}
