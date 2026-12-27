import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { at, command } from "../../test-support/door/door-world.ts";
import {
  closedAt,
  OWNER,
  openedAt,
  type WorkspaceClosingWorld,
  workspaceClosingWorld,
} from "../../test-support/workspace-closing/workspace-closing-world.ts";
import { err } from "../result/result.ts";
import { WORKSPACE_CLOSED_VERSION } from "./workspace-closed-index.ts";

// Given the workspace's events, when the deployment's owner closes or opens
// it, then its events or a refusal, and the index a session's call will read.
// Who may close or open is judged before the command, by the route for the
// owner token (the second part of #455), so the model takes the person given.

let world: WorkspaceClosingWorld;
beforeEach(() => {
  world = workspaceClosingWorld();
});
afterEach(() => world.dispose());

const CLOSE = { commandId: command("close"), closedBy: OWNER };
const OPEN = { commandId: command("open"), openedBy: OWNER };

describe("closing a workspace", () => {
  it("a workspace never closed is open, and the index holds no row", async () => {
    expect((await world.load()).model.state).toEqual({ status: "open" });
    expect(await world.closed()).toBeUndefined();
  });

  it("closes an open workspace, asserted by the person who closed it, and the index says since when", async () => {
    const closing = await world.close(CLOSE, 5_000);

    expect(closing.ok && closing.value).toEqual([
      expect.objectContaining({
        type: "WorkspaceClosed",
        v: 1,
        stream: { kind: "workspace", id: "workspace" },
        assertedBy: OWNER,
        occurredAt: 5_000,
        payload: { closedBy: OWNER },
      }),
    ]);
    expect((await world.load()).model.state).toEqual({ status: "closed", closedAt: 5_000, closedBy: OWNER });
    expect(await world.closed()).toEqual({ closedAt: 5_000 });
  });

  it("closes an open workspace as the control plane, as removal will", async () => {
    const closing = await world.close({ ...CLOSE, closedBy: { kind: "control_plane" } }, 5_000);

    expect(closing.ok && closing.value).toEqual([
      expect.objectContaining({
        type: "WorkspaceClosed",
        assertedBy: { kind: "control_plane" },
        payload: { closedBy: { kind: "control_plane" } },
      }),
    ]);
    expect((await world.load()).model.state).toEqual({
      status: "closed",
      closedAt: 5_000,
      closedBy: { kind: "control_plane" },
    });
    expect(await world.closed()).toEqual({ closedAt: 5_000 });
  });

  it("keeps only the kind and id of the person who closed or opened it, whatever else the caller carries", async () => {
    const caller = { kind: "person", id: "owner", name: "the owner" } as const;

    await world.close({ ...CLOSE, closedBy: caller }, 5_000);
    await world.open({ ...OPEN, openedBy: caller }, 6_000);

    expect((await world.log()).map(({ assertedBy, payload }) => ({ assertedBy, payload }))).toEqual([
      { assertedBy: OWNER, payload: { closedBy: OWNER } },
      { assertedBy: OWNER, payload: { openedBy: OWNER } },
    ]);
  });

  it("refuses to close a closed workspace, and appends nothing", async () => {
    await world.close(CLOSE, 5_000);

    expect(await world.close({ ...CLOSE, commandId: command("again") }, 6_000)).toEqual(
      err({ code: "workspace_already_closed" }),
    );
    expect((await world.load()).version).toBe(1);
    expect(await world.closed()).toEqual({ closedAt: 5_000 });
  });

  it("answers a retry of a close as it answered the first, and appends nothing more", async () => {
    const first = await world.close(CLOSE, 5_000);

    expect(await world.close(CLOSE, 6_000)).toEqual(first);
    expect((await world.load()).version).toBe(1);
  });
});

describe("opening a workspace again", () => {
  it("opens a closed workspace, and the index holds no row", async () => {
    await world.close(CLOSE, 5_000);

    const opening = await world.open(OPEN, 7_000);

    expect(opening.ok && opening.value).toEqual([
      expect.objectContaining({
        type: "WorkspaceOpened",
        v: 1,
        assertedBy: OWNER,
        occurredAt: 7_000,
        payload: { openedBy: OWNER },
      }),
    ]);
    expect((await world.load()).model.state).toEqual({ status: "open", openedAt: 7_000 });
    expect(await world.closed()).toBeUndefined();
  });

  it("refuses to open a workspace never closed, and appends nothing", async () => {
    expect(await world.open(OPEN, 7_000)).toEqual(err({ code: "workspace_already_open" }));
    expect((await world.load()).version).toBe(0);
  });

  it("refuses to open a workspace opened again already, and closes it once more after", async () => {
    await world.given(closedAt(500), openedAt(600));

    expect(await world.open(OPEN, 7_000)).toEqual(err({ code: "workspace_already_open" }));
    await world.close(CLOSE, 8_000);
    expect(await world.closed()).toEqual({ closedAt: 8_000 });
  });
});

describe("the index of whether the workspace is closed", () => {
  it("is written again from the stream when its version is not recorded", async () => {
    // Given events write no index, as a log from before step 24 would hold.
    await world.given(closedAt(500));
    expect(await world.closed()).toBeUndefined();

    await world.query("DELETE FROM index_versions WHERE name = 'workspace_closed'");
    await world.reopen(9_000);

    expect(await world.closed()).toEqual({ closedAt: 500 });
    expect(await world.query("SELECT version, rebuilt_at FROM index_versions WHERE name = 'workspace_closed'")).toEqual(
      [{ version: 1, rebuilt_at: 9_000 }],
    );
  });

  it("is written again from the stream when the version recorded is not the code's", async () => {
    await world.given(closedAt(500));
    await world.query(
      `UPDATE index_versions SET version = ${WORKSPACE_CLOSED_VERSION + 1} WHERE name = 'workspace_closed'`,
    );

    await world.reopen(9_000);

    expect(await world.closed()).toEqual({ closedAt: 500 });
    expect(await world.query("SELECT version, rebuilt_at FROM index_versions WHERE name = 'workspace_closed'")).toEqual(
      [{ version: WORKSPACE_CLOSED_VERSION, rebuilt_at: 9_000 }],
    );
  });

  it("is written over when the version recorded is not the code's and the workspace is still closed", async () => {
    await world.close(CLOSE, 5_000);
    await world.query(
      `UPDATE index_versions SET version = ${WORKSPACE_CLOSED_VERSION + 1} WHERE name = 'workspace_closed'`,
    );

    await world.reopen(9_000);

    expect(await world.closed()).toEqual({ closedAt: 5_000 });
  });

  it("is left as it is when its version is recorded", async () => {
    await world.given(closedAt(500));

    await world.reopen(9_000);

    expect(await world.closed()).toBeUndefined();
  });

  it("is emptied by a rebuild once the workspace was opened again", async () => {
    await world.close(CLOSE, 5_000);
    await world.given(openedAt(6_000));
    await world.query("DELETE FROM index_versions WHERE name = 'workspace_closed'");

    await world.reopen(9_000);

    expect(await world.closed()).toBeUndefined();
  });
});

describe("a decision's events", () => {
  it("are read back before they are appended, so a person's id the schema refuses throws and appends nothing", async () => {
    await expect(world.close({ ...CLOSE, closedBy: { kind: "person", id: "" } }, 5_000)).rejects.toThrow(
      /CloseWorkspace decided an event its own schema refuses/,
    );
    await world.given(closedAt(500));
    await expect(
      world.open({ commandId: command("open"), openedBy: { kind: "person", id: "" } }, 6_000),
    ).rejects.toThrow(/OpenWorkspaceAgain decided an event its own schema refuses/);

    expect((await world.log()).map((event) => event.type)).toEqual(["WorkspaceClosed"]);
  });
});

describe("the workspace's events", () => {
  it("throw on load when an opening follows no close", async () => {
    await world.given(openedAt(600));

    await expect(world.load()).rejects.toThrow("WorkspaceOpened cannot follow a workspace that is open");
  });

  it("throw on load when a close follows a close", async () => {
    await world.given(closedAt(500), closedAt(600));

    await expect(world.load()).rejects.toThrow("WorkspaceClosed cannot follow a workspace that is closed");
  });

  it("load a close the control plane recorded, the form removal will write", async () => {
    await world.given({
      ...closedAt(500),
      assertedBy: { kind: "control_plane" },
      payload: { closedBy: { kind: "control_plane" } },
    });

    expect((await world.load()).model.state).toEqual({
      status: "closed",
      closedAt: 500,
      closedBy: { kind: "control_plane" },
    });
  });

  it("throw on load when an opening names the control plane, since only a person opens", async () => {
    await world.given(closedAt(500));
    // Through the untyped record, since the event's own type allows no such opening.
    await world.record([{ ...openedAt(600), payload: { openedBy: { kind: "control_plane" } } }], at(600).now);

    await expect(world.load()).rejects.toThrow();
  });

  it("throw on load when the person recorded is not a person's id", async () => {
    await world.given({ ...closedAt(500), payload: { closedBy: { kind: "person", id: "" } } });

    await expect(world.load()).rejects.toThrow();
  });
});
