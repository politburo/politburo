import type { StoredEvent } from "../event/event.ts";
import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import {
  type ApplyPositionVersion,
  type CreatePosition,
  Position,
  type PositionEvent,
  type RemovePosition,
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
 * Takes away the position of each key an apply took away, in the order the
 * apply records them, the version before's order of keys (#259): a position no
 * session holds retires, with one PositionRetired; one a session holds drains,
 * with one PositionDrainApplied, and when its key is in `terminated` its drain
 * ends at once too, with a PositionRetired the applying owner asserts. A
 * position taken away is not carried to the apply's version: its drain or
 * retirement records the version that no longer holds its key. It follows the
 * other policies, so the sequence of no event they write moves. The apply
 * judged every key it took away, so a refusal here is a bug, and throws.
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
          const decided = position.remove(command, context);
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

/**
 * One RemovePosition per key the apply took away, in its order, under the
 * apply's command id: a key in `terminated` ends at once, any other drains,
 * or retires when no session holds it.
 */
function retirements(event: StoredEvent<TopologyApplied>): readonly RemovePosition[] {
  const { payload } = event;
  return payload.retired.map(({ key, id }) => ({
    commandId: event.commandId,
    position: id,
    topologyVersion: payload.version,
    ending: payload.terminated.includes(key) ? "terminate" : "drain",
    appliedBy: payload.appliedBy,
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
