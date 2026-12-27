import type { NewEvent, StoredEvent } from "../../src/event/event.ts";
import type { Loaded } from "../../src/model/model.ts";
import type { Result } from "../../src/result/result.ts";
import type { StorageRow } from "../../src/storage/storage.ts";
import type { Instant } from "../../src/time/time.ts";
import type {
  CloseWorkspace,
  OpenWorkspaceAgain,
  WorkspaceClosed,
  WorkspaceClosing,
  WorkspaceClosingError,
  WorkspaceClosingEvent,
  WorkspaceOpened,
} from "../../src/workspace-closing/workspace-closing.ts";
import { at, EARLIER, GIVEN_AT } from "../door/door-world.ts";
import type { FakeHostStorage } from "../fake-host.ts";
import { createHarness } from "../harness.ts";

// Given the workspace's own events, when the deployment's owner closes or
// opens it, then its events or a refusal, and the index of whether it is
// closed. Each step is its own call through the harness, which opens the
// workspace first, so the index is written again from the stream on any call
// where its version is not recorded or is not the code's.

type Modules = {
  readonly core: typeof import("../../src/index.ts");
  readonly model: typeof import("../../src/workspace-closing/workspace-closing.ts");
  readonly handlers: typeof import("../../src/workspace-closing/workspace-closing-handlers.ts");
  readonly index: typeof import("../../src/workspace-closing/workspace-closed-index.ts");
};

async function modules(): Promise<Modules> {
  return {
    core: await import("../../src/index.ts"),
    model: await import("../../src/workspace-closing/workspace-closing.ts"),
    handlers: await import("../../src/workspace-closing/workspace-closing-handlers.ts"),
    index: await import("../../src/workspace-closing/workspace-closed-index.ts"),
  };
}

type Outcome = Result<readonly StoredEvent[], WorkspaceClosingError>;

export interface WorkspaceClosingWorld {
  /** Appends the workspace's events, as if earlier commands had decided them, writing no index. */
  given(...events: readonly WorkspaceClosingEvent[]): Promise<void>;
  /** Appends events as they were recorded, at `recordedAt`, as a stored fixture holds them. */
  record(events: readonly NewEvent[], recordedAt: Instant): Promise<void>;
  /** The whole log, in log order. */
  log(): Promise<readonly StoredEvent[]>;
  close(command: CloseWorkspace, time: number): Promise<Outcome>;
  open(command: OpenWorkspaceAgain, time: number): Promise<Outcome>;
  load(): Promise<Loaded<WorkspaceClosing>>;
  /** What the index says, read as a session's call will read it. */
  closed(): Promise<{ readonly closedAt: Instant } | undefined>;
  /** Runs one statement over the storage, behind the core's back. */
  query(sql: string): Promise<readonly StorageRow[]>;
  /** Opens the workspace at `time`, as every call does. */
  reopen(time: number): Promise<void>;
  dispose(): void;
}

export function workspaceClosingWorld(): WorkspaceClosingWorld {
  const harness = createHarness();

  function call<T>(run: (loaded: Modules, storage: FakeHostStorage) => Promise<T>, opened = GIVEN_AT): Promise<T> {
    return harness.call(modules, async (loaded, host) => {
      await loaded.core.openWorkspace(host.storage, { at: opened });
      return run(loaded, host.storage);
    });
  }

  function append(events: readonly NewEvent[], recordedAt: Instant): Promise<void> {
    return call(async ({ core }, storage) => {
      await storage.transaction(async (tx) => {
        for (const event of events) {
          const version = (await core.readStream(tx, event.stream)).length;
          const appended = await core.appendEvents(tx, {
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
    given: (...events) => append(events, GIVEN_AT),
    record: append,
    log: () => call(({ core }, storage) => storage.transaction((tx) => core.readLog(tx, { after: 0, limit: 100 }))),
    close: (command, time) =>
      call(({ core, handlers }, storage) =>
        core.handle(storage, { handler: handlers.closeWorkspace, command, context: at(time) }),
      ),
    open: (command, time) =>
      call(({ core, handlers }, storage) =>
        core.handle(storage, { handler: handlers.openWorkspaceAgain, command, context: at(time) }),
      ),
    load: () =>
      call(({ core, model }, storage) =>
        storage.transaction((tx) => core.load(tx, model.WorkspaceClosing, model.WorkspaceClosing.id)),
      ),
    closed: () => call(({ index }, storage) => storage.transaction((tx) => index.readWorkspaceClosed(tx))),
    query: (sql) => call((_, storage) => storage.transaction((tx) => tx.query(sql, []))),
    reopen: (time) => call(async () => undefined, at(time).now),
    dispose: () => harness.dispose(),
  };
}

export const OWNER = { kind: "person", id: "owner" } as const;

function envelope(
  occurredAt: number,
): Pick<WorkspaceClosingEvent, "stream" | "assertedBy" | "occurredAt" | "commandId"> {
  return {
    stream: { kind: "workspace", id: "workspace" },
    assertedBy: OWNER,
    occurredAt: at(occurredAt).now,
    commandId: EARLIER,
  };
}

export function closedAt(occurredAt: number): WorkspaceClosed {
  return { type: "WorkspaceClosed", v: 1, ...envelope(occurredAt), payload: { closedBy: OWNER } };
}

export function openedAt(occurredAt: number): WorkspaceOpened {
  return { type: "WorkspaceOpened", v: 1, ...envelope(occurredAt), payload: { openedBy: OWNER } };
}
