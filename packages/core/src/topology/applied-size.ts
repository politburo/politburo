import type { GrantSet } from "../grant-set/grant-set.ts";
import { ID_MAX_LENGTH } from "../id/id.ts";
import type { PositionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { GroupDocument } from "../topology-document/topology-document.ts";
import type { GroupKey, PositionKey } from "../topology-document/topology-names.ts";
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
  const active = new Set(groups.map(({ key }) => key));
  const ending = new Set(terminated);
  type Removal = { key: GroupKey; drained: PositionId[]; terminated: PositionId[] };
  const groupsRetired = given.previousGroups
    .filter(({ key }) => !active.has(key))
    .map<Removal>(({ key }) => ({ key, drained: [], terminated: [] }));
  const removed = new Map<string, Removal>(groupsRetired.map((group) => [group.key, group]));
  // Partition once. Only a recorded removal takes a position out of the
  // carry list, where the size check reserves a full id for every entry.
  const carried: PositionIdEntry[] = [];
  for (const entry of given.joined ?? []) {
    const group = removed.get(entry.key.slice(0, entry.key.lastIndexOf(".")));
    if (group === undefined) carried.push(entry);
    else if (ending.has(entry.key)) group.terminated.push(entry.id);
    else group.drained.push(entry.id);
  }
  for (const group of groupsRetired) {
    group.drained.sort();
    group.terminated.sort();
  }
  const contents: Contents = {
    groups,
    groupsRetired,
    version,
    document,
    grants,
    added: [...keys].filter((key) => !held.has(key)),
    kept: [...[...keys].filter((key) => held.has(key)), ...carried],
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
