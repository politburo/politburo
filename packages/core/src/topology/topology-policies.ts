import type { StoredEvent } from "../event/event.ts";
import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import {
  type ApplyPositionVersion,
  type CreatePosition,
  Position,
  type PositionEvent,
  type RetirePosition,
} from "../position/position.ts";
import { ok } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { Topology, type TopologyApplied, type TopologyEvent } from "./topology.ts";

// What a topology's events lead to on other streams. The topology decides the
// apply; each position decides its own creation, and the topology's role
// bindings decide its first owner. The policies sit here, beside the event
// they read, so neither the position nor the role bindings depend on the
// topology.

/** Opens a stream for each position an apply adds, with one PositionCreated each, in key order. */
export const createPositions: Policy<EventBody<TopologyEvent>> = {
  name: "CreatePositions",
  source: Topology,
  streams(event) {
    switch (event.type) {
      case "TopologyApplied": {
        const streams = creations(event).map(({ position }) => Position.stream(position));
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      default:
        return unreachable(event.type);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "TopologyApplied": {
        const created: PositionEvent[] = [];
        // One after another: calls on one storage transaction are never made together.
        for (const command of creations(event)) {
          const { model: position } = await models.load(Position, command.position);
          const decided = position.create(command, context);
          if (!decided.ok) return decided;
          created.push(...decided.value);
        }
        return ok(created);
      }
      default:
        return unreachable(event.type);
    }
  },
};

/**
 * Binds the person who applied a topology as its first owner, with one
 * RoleBound, when the apply is the topology's first. A later version binds no
 * one: its topology has owners already.
 */
export const bindFirstOwner: Policy<EventBody<TopologyEvent>> = {
  name: "BindFirstOwner",
  source: Topology,
  streams(event) {
    switch (event.type) {
      case "TopologyApplied": {
        const streams = event.payload.version === 1 ? [RoleBindings.stream(event.payload.document.topology)] : [];
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      default:
        return unreachable(event.type);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "TopologyApplied": {
        const { payload } = event;
        if (payload.version !== 1) return ok([]);
        const { topology } = payload.document;
        const { model } = await models.load(RoleBindings, topology);
        return model.bindFirstOwner({ commandId: event.commandId, topology, person: payload.appliedBy.id }, context);
      }
      default:
        return unreachable(event.type);
    }
  },
};

/**
 * Carries each position an apply keeps to the apply's version, with one
 * PositionVersionApplied each, in key order, so every position of the topology
 * is at its latest version once the apply's transaction commits. A first
 * apply keeps none. It follows the other policies, so the sequence of no event
 * they write moves.
 */
export const applyPositionVersions: Policy<EventBody<TopologyEvent>> = {
  name: "ApplyPositionVersions",
  source: Topology,
  streams(event) {
    switch (event.type) {
      case "TopologyApplied": {
        const streams = versionsApplied(event).map(({ position }) => Position.stream(position));
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      default:
        return unreachable(event.type);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "TopologyApplied": {
        const applied: PositionEvent[] = [];
        // One after another: calls on one storage transaction are never made together.
        for (const command of versionsApplied(event)) {
          const { model: position } = await models.load(Position, command.position);
          const decided = position.applyVersion(command, context);
          if (!decided.ok) return decided;
          applied.push(...decided.value);
        }
        return ok(applied);
      }
      default:
        return unreachable(event.type);
    }
  },
};

/**
 * Retires the position of each key an apply retires, with one PositionRetired
 * each, in the order the apply records them, the version before's order of
 * keys. A retired position is not carried to the apply's version: its
 * retirement records the version that no longer holds its key. It follows the
 * other policies, so the sequence of no event they write moves. The apply
 * retires only a key whose position no session was ever bound to and that
 * holds no mail, so a refusal here is a bug, and throws.
 */
export const retirePositions: Policy<EventBody<TopologyEvent>> = {
  name: "RetirePositions",
  source: Topology,
  streams(event) {
    switch (event.type) {
      case "TopologyApplied": {
        const streams = retirements(event).map(({ position }) => Position.stream(position));
        return { reads: streams, writes: streams } satisfies DeclaredStreams;
      }
      default:
        return unreachable(event.type);
    }
  },
  async decide(models, event, context) {
    switch (event.type) {
      case "TopologyApplied": {
        const retired: PositionEvent[] = [];
        // One after another: calls on one storage transaction are never made together.
        for (const command of retirements(event)) {
          const { model: position } = await models.load(Position, command.position);
          const decided = position.retire(command, context);
          if (!decided.ok) return decided;
          retired.push(...decided.value);
        }
        return ok(retired);
      }
      default:
        return unreachable(event.type);
    }
  },
};

/** One RetirePosition per key the apply retires, in its order, under the apply's command id. */
function retirements(event: StoredEvent<TopologyApplied>): readonly RetirePosition[] {
  const { payload } = event;
  return payload.retired.map(({ id }) => ({
    commandId: event.commandId,
    position: id,
    topologyVersion: payload.version,
  }));
}

/** One ApplyPositionVersion per key the apply keeps, in its order of keys, under the apply's command id. */
function versionsApplied(event: StoredEvent<TopologyApplied>): readonly ApplyPositionVersion[] {
  const { payload } = event;
  const kept = new Set(payload.kept);
  return payload.positions
    .filter(({ key }) => kept.has(key))
    .map(({ id }) => ({ commandId: event.commandId, position: id, topologyVersion: payload.version }));
}

/** One CreatePosition per position the apply adds, in its order of keys, under the apply's command id. */
function creations(event: StoredEvent<TopologyApplied>): readonly CreatePosition[] {
  const { payload } = event;
  const added = new Set(payload.added);
  return payload.positions.flatMap(({ key, id }, index) => {
    // The apply records one id per position of its document, in the same
    // order, and the topology's fold throws on any other: this cannot differ.
    const placed = payload.document.positions[index];
    if (placed?.key !== key) {
      throw new Error(`TopologyApplied in topology/${event.stream.id} gives id ${id} to ${key} out of key order`);
    }
    if (!added.has(key)) return [];
    return {
      commandId: event.commandId,
      position: id,
      topology: payload.document.topology,
      topologyVersion: payload.version,
      key,
      team: placed.team,
      role: placed.role,
    } satisfies CreatePosition;
  });
}
