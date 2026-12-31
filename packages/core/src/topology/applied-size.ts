import type { GrantSet } from "../grant-set/grant-set.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { GroupDocument } from "../topology-document/topology-document.ts";
import type { PositionKey } from "../topology-document/topology-names.ts";
import type { PositionIdEntry, TopologyAppliedV7Payload } from "./topology.ts";

// One refusal across hosts. Leave room for the other columns and for checking
// the payload under the 8 MB SQLite row limit (#54).
// https://developers.cloudflare.com/durable-objects/platform/limits/
const budget = 1_900_000;
const longestId = "x".repeat(ID_MAX_LENGTH);
const encoder = new TextEncoder();
const bytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).byteLength;

export type TooLarge = { readonly code: "topology_too_large"; readonly bytes: number; readonly budget: number };

type Contents = Omit<TopologyAppliedV7Payload, "positions" | "drainEndsBy">;

/**
 * The parts of the next payload known at plan time, checked again by apply.
 * Reserve a full id for a new key and the longest instant for a drain.
 * Count the brackets once, then the items and separating commas. Never
 * stringify the whole grant set: its expanded scopes can exceed a gigabyte.
 */
export function checkedContents(given: {
  readonly version: number;
  readonly document: GroupDocument;
  readonly grants: GrantSet;
  readonly previous: readonly PositionIdEntry[];
  readonly joined?: readonly PositionIdEntry[];
  readonly previousGroups: TopologyAppliedV7Payload["groups"];
  readonly terminated: readonly PositionKey[];
  readonly person: string;
  readonly limited: boolean;
}): Result<Contents, TooLarge> {
  const { version, document, grants, previous, terminated, person, limited } = given;
  const held = new Map(previous.map(({ key, id }) => [key, id]));
  const keys = new Set(document.positions.map(({ key }) => key));
  const groups = (document.groups ?? []).map(({ key, up_to }) => ({ key, ceiling: up_to }));
  const active = new Set<string>(groups.map(({ key }) => key));
  const ending = new Set(terminated);
  const groupsRetired = given.previousGroups
    .filter(({ key }) => !active.has(key))
    .map(({ key }) => {
      const members = (given.joined ?? []).filter((entry) => entry.key.startsWith(`${key}.`));
      return {
        key,
        drained: members
          .filter((entry) => !ending.has(entry.key))
          .map(({ id }) => id)
          .sort(),
        terminated: members
          .filter((entry) => ending.has(entry.key))
          .map(({ id }) => id)
          .sort(),
      };
    });
  const contents: Contents = {
    groups,
    groupsRetired,
    version,
    document,
    grants,
    added: [...keys].filter((key) => !held.has(key)),
    kept: [
      ...[...keys].filter((key) => held.has(key)),
      ...(given.joined ?? []).filter(({ key }) => active.has(key.slice(0, key.lastIndexOf(".")))),
    ],
    retired: previous.filter(({ key }) => !keys.has(key)),
    terminated: terminated.filter((key) => held.has(key)),
    appliedBy: { kind: "person", id: person },
  };
  const positions = document.positions.map(({ key }) => ({ key, id: held.get(key) ?? longestId }));
  let reached = bytes({
    ...contents,
    // Reserve a full id for each actual carry, including those over a lowered ceiling.
    kept: contents.kept.map((entry) => (typeof entry === "string" ? entry : { key: entry.key, id: longestId })),
    document: { ...document, positions: [], roles: [] },
    positions: [],
    grants: [],
    ...(limited ? { drainEndsBy: Number.MIN_SAFE_INTEGER } : {}),
  });
  if (reached > budget) return err({ code: "topology_too_large", bytes: reached, budget });
  for (const entries of [document.positions, document.roles, positions, grants]) {
    let comma = 0;
    for (const entry of entries) {
      reached += comma + bytes(entry);
      if (reached > budget) return err({ code: "topology_too_large", bytes: reached, budget });
      comma = 1;
    }
  }
  return ok(contents);
}
