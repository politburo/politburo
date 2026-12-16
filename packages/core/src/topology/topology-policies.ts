import type { StoredEvent } from "../event/event.ts";
import type { DeclaredStreams, Policy } from "../handler/handler.ts";
import type { EventBody } from "../model/model.ts";
import { type CreatePosition, Position, type PositionEvent } from "../position/position.ts";
import { ok } from "../result/result.ts";
import { RoleBindings } from "../role-bindings/role-bindings.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import { Topology, type TopologyApplied, type TopologyEvent } from "./topology.ts";

// What a topology's events lead to on other streams. The topology decides the
// apply; each position decides its own creation, and the topology's role
// bindings decide its first owner. The policies sit here, beside the event
// they read, so neither the position nor the role bindings depend on the
// topology.

/** Opens a stream for each position an apply names, with one PositionCreated each. */
export const createPositions: Policy<EventBody<TopologyEvent>> = {
  name: "CreatePositions",
  source: Topology,
  streams(event) {
    switch (event.type) {
      case "TopologyApplied": {
        const streams = event.payload.positions.map(({ id }) => Position.stream(id));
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

/** One CreatePosition per position the apply names, in its order of keys, under the apply's command id. */
function creations(event: StoredEvent<TopologyApplied>): readonly CreatePosition[] {
  const { payload } = event;
  return payload.positions.map(({ key, id }, index) => {
    // The apply records one id per position of its document, in the same
    // order, and the topology's fold throws on any other: this cannot differ.
    const placed = payload.document.positions[index];
    if (placed?.key !== key) {
      throw new Error(`TopologyApplied in topology/${event.stream.id} gives id ${id} to ${key} out of key order`);
    }
    return {
      commandId: event.commandId,
      position: id,
      topology: payload.document.topology,
      topologyVersion: payload.version,
      key,
      team: placed.team,
      role: placed.role,
    };
  });
}
