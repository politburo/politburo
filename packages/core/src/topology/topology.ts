import { z } from "zod";
import type { NewEvent, StoredEvent, StreamRef } from "../event/event.ts";
import { type GrantSet, grantSet, storedGrantSet } from "../grant-set/grant-set.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { Command } from "../handler/handler.ts";
import type { Caller } from "../identity/identity.ts";
import type { EventBody } from "../model/model.ts";
import { type PositionId, positionId } from "../position-id/position-id.ts";
import { err, ok, type Result } from "../result/result.ts";
import type { RoleBindings } from "../role-bindings/role-bindings.ts";
import {
  type NormalisedTopology,
  normaliseTopology,
  storedNormalisedTopology,
  storedPositionKey,
  storedTopologyInvalid,
  type TopologyInvalid,
} from "../topology-document/topology-document.ts";
import type { PositionKey, TopologyName } from "../topology-document/topology-names.ts";
import { unreachable } from "../unreachable/unreachable.ts";

// The structure of one topology, as applied versions in its own stream. Each
// apply records what it decided and what it computed: the normalised
// document, the grant set worked out from it and a new id for every position
// key. Replay reads all three from the event and never works them out again.
// It keeps every version it applied, not only the latest, since a session
// bound at one version is given that version's charter after another applies.

/** Who applied a topology: a person the host identified. */
export type Applier = Extract<Caller, { readonly kind: "person" }>;

/** A position key and the id made for it when it first appeared. */
export type PositionIdEntry = { readonly key: PositionKey; readonly id: PositionId };

export type TopologyAppliedPayload = {
  /** The version this apply made: 1 for the first, then one more than its base. */
  readonly version: number;
  readonly document: NormalisedTopology;
  readonly grants: GrantSet;
  /** One entry per position of the document, in the document's order of keys. */
  readonly positions: readonly PositionIdEntry[];
  readonly appliedBy: Applier;
};

/** Asserted by the control plane: applying is its own decision about its own records. */
export type TopologyApplied = NewEvent<"TopologyApplied", 1, TopologyAppliedPayload>;
export type TopologyEvent = TopologyApplied;

const topologyEvents = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("TopologyApplied"),
    v: z.literal(1),
    payload: z.strictObject({
      version: z.int().min(1),
      document: storedNormalisedTopology,
      grants: storedGrantSet,
      positions: z.array(
        z.strictObject({
          key: storedPositionKey,
          id: z.string().transform((input, context) => {
            const made = positionId(input);
            if (made.ok) return made.value;
            context.issues.push({ code: "custom", input, message: made.error.code });
            return z.NEVER;
          }),
        }),
      ),
      appliedBy: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("person"), id: z.string().min(1) })]),
    }),
  }),
]);

/**
 * Each status carries only what exists in it: a topology never applied has no
 * document. An applied one is its latest version, with each version before it,
 * oldest first, in `earlier`: version N at index N - 1. The latest is kept
 * once, in the state's own fields, so the two can never disagree.
 */
export type TopologyState =
  | { readonly status: "not_applied" }
  | ({ readonly status: "applied" } & TopologyAppliedPayload & {
        readonly earlier: readonly TopologyAppliedPayload[];
      });

export type TopologyError =
  | TopologyInvalid
  /** The topology exists, and the person applying it is not one of its owners. */
  | { readonly code: "topology_not_owner" }
  /** The base the command names is not the topology's current version, which this carries. */
  | { readonly code: "topology_version_conflict"; readonly current: number }
  /** The base is current, but the topology has been applied already; re-apply comes with plan and diff. */
  | { readonly code: "topology_reapply_not_supported" }
  /** The document names another topology than the one being applied. */
  | { readonly code: "topology_name_mismatch" };

export const topologyError: z.ZodType<TopologyError> = z.union([
  storedTopologyInvalid,
  z.strictObject({ code: z.literal("topology_not_owner") }),
  z.strictObject({ code: z.literal("topology_version_conflict"), current: z.int().min(0) }),
  z.strictObject({ code: z.literal("topology_reapply_not_supported") }),
  z.strictObject({ code: z.literal("topology_name_mismatch") }),
]);

/**
 * Apply a topology document. `topology` is the topology being applied, which
 * names its stream; the document must name the same one. `baseVersion` is the
 * version the caller expects to replace: 0 when the topology has never been
 * applied. `document` is the file's parsed form, as normaliseTopology takes it.
 */
export type ApplyTopology = Command & {
  readonly topology: TopologyName;
  readonly baseVersion: number;
  readonly document: unknown;
  readonly appliedBy: Applier;
};

type Decision = Result<readonly TopologyEvent[], TopologyError>;

export class Topology {
  static readonly streamKind: string = "topology";
  static readonly events: z.ZodType<EventBody<TopologyEvent>> = topologyEvents;

  readonly state: TopologyState;

  private constructor(state: TopologyState) {
    this.state = state;
  }

  static stream(name: TopologyName): StreamRef {
    return { kind: Topology.streamKind, id: name };
  }

  static fromEvents(events: readonly StoredEvent<TopologyEvent>[]): Topology {
    return events.reduce((topology, event) => topology.#evolve(event), new Topology({ status: "not_applied" }));
  }

  /** The version applied last, or 0 when there is none. */
  get version(): number {
    switch (this.state.status) {
      case "not_applied":
        return 0;
      case "applied":
        return this.state.version;
      default:
        return unreachable(this.state);
    }
  }

  /** The version applied as `version`, or undefined for one it never applied. */
  at(version: number): TopologyAppliedPayload | undefined {
    switch (this.state.status) {
      case "not_applied":
        return undefined;
      case "applied": {
        const { status: _status, earlier, ...latest } = this.state;
        if (version === latest.version) return latest;
        return Number.isInteger(version) && version >= 1 ? earlier[version - 1] : undefined;
      }
      default:
        return unreachable(this.state);
    }
  }

  /**
   * Apply a version of this topology. Once the topology exists only one of
   * its owners, whom `bindings` (its role bindings) name, may apply it; that
   * is judged first, so a person who is not an owner learns nothing of its
   * version or of what is wrong with their document. A first apply is open to
   * any person the host identified, since it creates the topology and binds
   * its first owner.
   */
  apply(command: ApplyTopology, bindings: RoleBindings, context: CallContext): Decision {
    const current = this.version;
    if (current > 0 && !bindings.holds(command.appliedBy.id, "owner")) return err({ code: "topology_not_owner" });
    if (command.baseVersion !== current) return err({ code: "topology_version_conflict", current });
    if (current > 0) return err({ code: "topology_reapply_not_supported" });
    const document = normaliseTopology(command.document);
    if (!document.ok) return document;
    if (document.value.topology !== command.topology) return err({ code: "topology_name_mismatch" });
    const payload: TopologyAppliedPayload = {
      version: current + 1,
      document: document.value,
      grants: grantSet(document.value),
      positions: document.value.positions.map(({ key }) => ({ key, id: newPositionId(context) })),
      // Copied field by field: the event's schema is strict, and a key the
      // caller's object happened to carry would make the stream unloadable.
      appliedBy: { kind: "person", id: command.appliedBy.id },
    };
    // Read back as a load will read it, so an event the model could not load
    // is never appended: that would make every later load of the stream throw.
    const readBack = Topology.events.safeParse({ type: "TopologyApplied", v: 1, payload });
    if (!readBack.success) {
      throw new Error(`ApplyTopology decided an event its own schema refuses:\n${z.prettifyError(readBack.error)}`);
    }
    return ok([
      {
        type: "TopologyApplied",
        v: 1,
        stream: Topology.stream(command.topology),
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
        commandId: command.commandId,
        payload,
      },
    ]);
  }

  // Never refuses an event: the decision above already did. An event that
  // cannot follow the state is a bug or corruption, so it throws.
  #evolve(event: StoredEvent<TopologyEvent>): Topology {
    switch (event.type) {
      case "TopologyApplied": {
        const { payload } = event;
        const at = `topology/${event.stream.id} at stream version ${event.streamVersion}`;
        if (payload.version !== this.version + 1) {
          throw new Error(`TopologyApplied version ${payload.version} cannot follow version ${this.version} in ${at}`);
        }
        const keys = payload.document.positions.map((position) => position.key);
        const covered =
          payload.positions.length === keys.length &&
          payload.positions.every((entry, index) => entry.key === keys[index]);
        if (!covered) throw new Error(`TopologyApplied in ${at} does not give one id per position key, in key order`);
        const earlier = this.at(this.version);
        return new Topology({
          status: "applied",
          ...payload,
          earlier: this.state.status === "applied" && earlier !== undefined ? [...this.state.earlier, earlier] : [],
        });
      }
      default:
        return unreachable(event.type);
    }
  }
}

function newPositionId(context: CallContext): PositionId {
  const made = positionId(context.newId());
  if (!made.ok) throw new Error(`The call context gave a new id that does not parse: ${made.error.code}`);
  return made.value;
}
