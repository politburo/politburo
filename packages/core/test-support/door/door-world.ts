import { type CommandId, commandId, type NewEvent, type StoredEvent } from "../../src/event/event.ts";
import type { CallContext } from "../../src/handler/call-context.ts";
import type { Command, Handler } from "../../src/handler/handler.ts";
import type { JsonObject } from "../../src/json/json.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { DomainError, Result } from "../../src/result/result.ts";
import type { StorageRow } from "../../src/storage/storage.ts";
import { type Instant, instant } from "../../src/time/time.ts";
import type { FakeHostStorage } from "../fake-host.ts";
import { createHarness } from "../harness.ts";
import {
  type Door,
  type DoorClosed,
  type DoorEvent,
  type DoorId,
  type DoorInstalled,
  type DoorOpened,
  doorId,
} from "./door.ts";

// Given events, when a command, then events or an error: the shape every test
// of a decision takes. Each step is its own call through the harness, so the
// core, the door and its handlers are loaded afresh each time, over a
// connection that sees only what earlier calls committed.

/** The core, the door model and the door's handlers, loaded afresh for one call. */
export type DoorModules = {
  readonly core: Pick<
    typeof import("../../src/index.ts"),
    "readStream" | "appendEvents" | "readLog" | "load" | "handle" | "openWorkspace"
  >;
  readonly door: typeof import("./door.ts");
  readonly handlers: typeof import("./door-handlers.ts");
};

// The harness reloads these on every call. Importing the public entry point
// here would also reload unrelated code, such as the HTTP routes (#625).
async function modules(): Promise<DoorModules> {
  const { readStream, appendEvents, readLog } = await import("../../src/event-store/event-store.ts");
  const { load } = await import("../../src/model/model.ts");
  const { handle } = await import("../../src/handler/handler.ts");
  const { openWorkspace } = await import("../../src/workspace/workspace.ts");
  return {
    core: { readStream, appendEvents, readLog, load, handle, openWorkspace },
    door: await import("./door.ts"),
    handlers: await import("./door-handlers.ts"),
  };
}

export interface DoorWorld {
  /** Appends events to their streams, as if earlier commands had decided them. */
  given(...events: readonly DoorEvent[]): Promise<void>;
  /** Handles one command, with a handler picked from freshly loaded modules. */
  when<C extends Command, E extends DomainError & JsonObject>(
    handler: (modules: DoorModules) => Handler<C, E>,
    command: C,
    context: CallContext,
  ): Promise<Result<readonly StoredEvent[], E>>;
  /** Loads one door through the shared load function. */
  load(id: DoorId): Promise<Loaded<Door>>;
  /** Appends events without parsing them for a model, as corruption or a future version would. */
  appendRaw(...events: readonly NewEvent[]): Promise<void>;
  /** Runs one statement over the storage, behind the core's back. */
  query(sql: string): Promise<readonly StorageRow[]>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  dispose(): void;
}

/** When `given` events were recorded: before any call a test makes. */
export const GIVEN_AT: Instant = made(instant(1_000));

export function doorWorld(): DoorWorld {
  const harness = createHarness();

  function call<T>(run: (loaded: DoorModules, storage: FakeHostStorage) => Promise<T>): Promise<T> {
    return harness.call(modules, async (loaded, host) => {
      await loaded.core.openWorkspace(host.storage, { at: GIVEN_AT });
      return run(loaded, host.storage);
    });
  }

  async function append(events: readonly NewEvent[]): Promise<void> {
    await call(async ({ core }, storage) => {
      await storage.transaction(async (tx) => {
        for (const event of events) {
          const version = (await core.readStream(tx, event.stream)).length;
          const appended = await core.appendEvents(tx, {
            stream: event.stream,
            expectedVersion: version,
            recordedAt: GIVEN_AT,
            events: [event],
          });
          if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
        }
      });
    });
  }

  return {
    given: (...events) => append(events),
    appendRaw: (...events) => append(events),
    when: (handler, command, context) =>
      call((loaded, storage) => loaded.core.handle(storage, { handler: handler(loaded), command, context })),
    load: (id) => call(({ core, door }, storage) => storage.transaction((tx) => core.load(tx, door.Door, id))),
    query: (sql) => call((_, storage) => storage.transaction((tx) => tx.query(sql, []))),
    log: () =>
      call(({ core }, storage) =>
        storage.transaction(async (tx) => {
          // Page by page, so no length of log is cut short.
          const all: StoredEvent[] = [];
          for (;;) {
            const page = await core.readLog(tx, { after: all.at(-1)?.sequence ?? 0, limit: 100 });
            if (page.length === 0) return all;
            all.push(...page);
          }
        }),
      ),
    dispose: () => harness.dispose(),
  };
}

/** The command id of every `given` event. */
export const EARLIER: CommandId = made(commandId("earlier"));

export const FRONT: DoorId = made(doorId("front"));
export const BACK: DoorId = made(doorId("back"));

function envelope(
  id: DoorId,
  occurredAt: number,
): Pick<DoorEvent, "stream" | "assertedBy" | "occurredAt" | "commandId"> {
  return {
    stream: { kind: "door", id },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(occurredAt)),
    commandId: EARLIER,
  };
}

export function installed(id: DoorId, occurredAt = 500): DoorInstalled {
  return { type: "DoorInstalled", v: 1, ...envelope(id, occurredAt), payload: { name: id, keyId: `key-of-${id}` } };
}

export function opened(id: DoorId, occurredAt = 600): DoorOpened {
  return { type: "DoorOpened", v: 1, ...envelope(id, occurredAt), payload: {} };
}

export function closed(id: DoorId, occurredAt = 700): DoorClosed {
  return { type: "DoorClosed", v: 1, ...envelope(id, occurredAt), payload: {} };
}

/** A call context at a time, whose new ids are `key-1`, `key-2` and so on. */
export function at(milliseconds: number): CallContext {
  let issued = 0;
  return {
    now: made(instant(milliseconds)),
    newId: () => {
      issued += 1;
      return `key-${issued}`;
    },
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
