import { type CommandId, commandId, type NewEvent, type StoredEvent } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import { recordOutcome } from "../../src/handler/command-outcome.ts";
import type { Host } from "../../src/host/host.ts";
import type { JsonObject } from "../../src/json/json.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { Position } from "../../src/position/position.ts";
import type { PositionId } from "../../src/position-id/position-id.ts";
import type { Result } from "../../src/result/result.ts";
import type {
  BindRole,
  ReassignError,
  ReassignRole,
  RoleBindings,
  RoleBindingsError,
  RoleBound,
  UnbindRole,
} from "../../src/role-bindings/role-bindings.ts";
import type { Storage } from "../../src/storage/storage.ts";
import { type Instant, instant } from "../../src/time/time.ts";
import type { ApplyRefusal } from "../../src/topology/apply-refusal.ts";
import type { ApplyTopology, Topology } from "../../src/topology/topology.ts";
import type { AppliedTopology } from "../../src/topology/topology-handlers.ts";
import type { TopologyName } from "../../src/topology-document/topology-names.ts";
import { createHarness } from "../harness.ts";

// Given events, when a command, then events or an error, for the topology, the
// positions its apply creates and the people bound to roles in it.
// Each step is its own call through the harness, so the core is loaded afresh
// each time, over a connection that sees only what earlier calls committed.

type Core = typeof import("../../src/index.ts");

export interface TopologyWorld {
  /** Appends events to their streams, recorded at `GIVEN_AT`, as if earlier commands had decided them. */
  given(...events: readonly NewEvent[]): Promise<void>;
  /** Appends events to their streams, recorded at the time given. */
  record(events: readonly NewEvent[], recordedAt: Instant): Promise<void>;
  /** Applies one `ApplyTopology` through the core's own operation, which names what it removes: its events alone. */
  when(
    command: Omit<ApplyTopology, "removing" | "addingBack">,
    context: CallContext,
  ): Promise<Result<readonly StoredEvent[], ApplyRefusal>>;
  /** Applies one `ApplyTopology` as `when` does, with what its returns left uncollected. */
  applied(
    command: Omit<ApplyTopology, "removing" | "addingBack">,
    context: CallContext,
  ): Promise<Result<AppliedTopology, ApplyRefusal>>;
  /** Handles one `BindRole` through the core's own handler. */
  bind(command: BindRole, context: CallContext): Promise<Result<readonly StoredEvent[], RoleBindingsError>>;
  /** Handles one `UnbindRole` through the core's own handler. */
  unbind(command: UnbindRole, context: CallContext): Promise<Result<readonly StoredEvent[], RoleBindingsError>>;
  /** Handles one `ReassignRole`, the control plane's takeover, through the core's own handler. */
  reassign(command: ReassignRole, context: CallContext): Promise<Result<readonly StoredEvent[], ReassignError>>;
  /** Loads one topology's role bindings through the shared load function. */
  loadRoleBindings(topology: TopologyName): Promise<Loaded<RoleBindings>>;
  /** Loads one topology through the shared load function. */
  load(name: TopologyName): Promise<Loaded<Topology>>;
  /** Loads one position through the shared load function. */
  loadPosition(id: PositionId): Promise<Loaded<Position>>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  /**
   * Stores a refusal against a command id, at `GIVEN_AT`, as the core stored
   * one before a change of what it refuses, so a test can show a retry
   * replays it.
   */
  recordRefusal(record: {
    readonly commandId: string;
    readonly commandName: string;
    readonly error: JsonObject;
  }): Promise<void>;
  dispose(): void;
}

/** When `given` events were recorded: before any call a test makes. */
export const GIVEN_AT: Instant = made(instant(1_000));

export function topologyWorld(): TopologyWorld {
  const harness = createHarness();
  const core = (): Promise<Core> => import("../../src/index.ts");

  function call<T>(
    run: (loaded: Core, storage: Storage, parts: Pick<Host, "notify" | "wake">) => Promise<T>,
  ): Promise<T> {
    return harness.call(core, async (loaded, host) => {
      await loaded.openWorkspace(host.storage, { at: GIVEN_AT });
      return run(loaded, host.storage, host);
    });
  }

  async function record(events: readonly NewEvent[], recordedAt: Instant): Promise<void> {
    await call(async (loaded, storage) => {
      await storage.transaction(async (tx) => {
        for (const event of events) {
          const version = (await loaded.readStream(tx, event.stream)).length;
          const appended = await loaded.appendEvents(tx, {
            stream: event.stream,
            expectedVersion: version,
            recordedAt,
            events: [event],
          });
          if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
        }
      });
    });
  }

  return {
    given: (...events) => record(events, GIVEN_AT),
    record,
    when: async (command, context) => {
      const applied = await call((loaded, storage, { notify, wake }) =>
        loaded.applyTopology({ storage, notify, wake }, { command, context }),
      );
      return applied.ok ? { ok: true, value: applied.value.events } : applied;
    },
    applied: (command, context) =>
      call((loaded, storage, { notify, wake }) =>
        loaded.applyTopology({ storage, notify, wake }, { command, context }),
      ),
    bind: (command, context) =>
      call((loaded, storage) => loaded.handle(storage, { handler: loaded.bindRole, command, context })),
    unbind: (command, context) =>
      call((loaded, storage) => loaded.handle(storage, { handler: loaded.unbindRole, command, context })),
    reassign: (command, context) =>
      call((loaded, storage) => loaded.handle(storage, { handler: loaded.reassignRole, command, context })),
    loadRoleBindings: (topology) =>
      call((loaded, storage) => storage.transaction((tx) => loaded.load(tx, loaded.RoleBindings, topology))),
    load: (name) => call((loaded, storage) => storage.transaction((tx) => loaded.load(tx, loaded.Topology, name))),
    loadPosition: (id) => call((loaded, storage) => storage.transaction((tx) => loaded.load(tx, loaded.Position, id))),
    log: () =>
      call((loaded, storage) =>
        storage.transaction(async (tx) => {
          // Page by page, so no length of log is cut short.
          const all: StoredEvent[] = [];
          for (;;) {
            const page = await loaded.readLog(tx, { after: all.at(-1)?.sequence ?? 0, limit: 100 });
            if (page.length === 0) return all;
            all.push(...page);
          }
        }),
      ),
    recordRefusal: ({ commandId, commandName, error }) =>
      call((_loaded, storage) =>
        // Through the core's own writer, so a refusal its reader would not
        // take fails here rather than on the replay.
        storage.transaction((tx) =>
          recordOutcome(tx, {
            commandId: command(commandId),
            commandName,
            outcome: { kind: "error", error },
            recordedAt: GIVEN_AT,
          }),
        ),
      ),
    dispose: () => harness.dispose(),
  };
}

/** A call context at a time, whose new ids are `position-1`, `position-2` and so on. */
export function at(milliseconds: number): CallContext {
  let issued = 0;
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      issued += 1;
      return `position-${issued}`;
    },
  };
}

/** A call context at a time whose new ids are `<prefix>-1`, `<prefix>-2` and on, for a later call whose ids must not meet an earlier one's. */
export function idsFrom(prefix: string, milliseconds: number): CallContext {
  let issued = 0;
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      issued += 1;
      return `${prefix}-${issued}`;
    },
  };
}

/** A call context at a time that fails the test if the core asks it for a new id. */
export function noNewIds(milliseconds: number): CallContext {
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      throw new Error("The core asked for a new id where it should make none");
    },
  };
}

/**
 * The RoleBound the first apply of `topology` would have recorded, through
 * its policy, binding `person` as the first owner: what makes them an owner
 * in a world given an applied topology.
 */
export function firstOwnerBound(person: string, topology = "build"): RoleBound {
  return {
    type: "RoleBound",
    v: 1,
    stream: { kind: "role-bindings", id: topology },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(500)),
    commandId: command("apply"),
    payload: { person, role: "owner", boundBy: { kind: "control_plane" } },
  };
}

export function command(id: string): CommandId {
  return made(commandId(id));
}

// Throwing here is a test's shortcut to a valid value; domain code checks `ok`.
export function made<T>(result: Result<T, { readonly code: string }>): T {
  if (!result.ok) throw new Error(`Expected a value, got ${result.error.code}`);
  return result.value;
}
