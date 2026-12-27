import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredEvent } from "../../src/event/event.ts";
import { command } from "../door/door-world.ts";
import { eventFixture, readEventFixture } from "../fixtures/event-fixtures.ts";
import { OWNER, type WorkspaceClosingWorld, workspaceClosingWorld } from "./workspace-closing-world.ts";

// The stored WorkspaceClosed v1 and WorkspaceOpened v1, written by version 1
// and reopened by every later one. They are written as the code writes them:
// the deployment's owner closes the workspace, then opens it again.

let world: WorkspaceClosingWorld;
beforeEach(() => {
  world = workspaceClosingWorld();
});
afterEach(() => world.dispose());

async function writtenByThisVersion(): Promise<{ readonly closed: StoredEvent; readonly opened: StoredEvent }> {
  const closing = await world.close({ commandId: command("close"), closedBy: OWNER }, 1_798_300_000_000);
  const opening = await world.open({ commandId: command("open"), openedBy: OWNER }, 1_798_300_600_000);
  const [closed] = closing.ok ? closing.value : [];
  const [opened] = opening.ok ? opening.value : [];
  if (closed === undefined || opened === undefined) throw new Error("Expected a close and an opening");
  return { closed, opened };
}

describe("the stored WorkspaceClosed v1 and WorkspaceOpened v1", () => {
  // While v1 is the version the code writes. When v2 of either arrives, this
  // test moves to its v2 fixture, and this one is only reopened.
  it("are what the code writes now, field for field", async () => {
    const { closed, opened } = await writtenByThisVersion();

    expect(eventFixture(closed)).toEqual(closed);
    expect(eventFixture(opened)).toEqual(opened);
  });

  it("reopen: they append to a fresh log unchanged and load into the states they record", async () => {
    const closed = readEventFixture("WorkspaceClosed", 1);
    const opened = readEventFixture("WorkspaceOpened", 1);
    const { streamVersion: _v1, sequence: _s1, recordedAt: closedRecorded, ...closedEvent } = closed;
    const { streamVersion: _v2, sequence: _s2, recordedAt: openedRecorded, ...openedEvent } = opened;

    await world.record([closedEvent], closedRecorded);
    expect((await world.load()).model.state).toEqual({
      status: "closed",
      closedAt: closed.occurredAt,
      closedBy: OWNER,
    });
    await world.record([openedEvent], openedRecorded);

    expect(await world.log()).toEqual([closed, opened]);
    expect((await world.load()).model.state).toEqual({ status: "open", openedAt: 1_798_300_600_000 });
    expect(closed.payload).toEqual({ closedBy: { kind: "person", id: "owner" } });
    expect(opened.payload).toEqual({ openedBy: { kind: "person", id: "owner" } });
  });
});
