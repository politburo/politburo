import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { origin, signIn } from "../browser-sign-in/passkey-test-support.ts";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { WorkspaceObject } from "../workspace-object/workspace-object.ts";

function visit(path: string, init?: RequestInit) {
  return exports.default.fetch(new Request(origin + path, { ...init, redirect: "manual" }));
}
const path = "/workspaces/tree?workspace=studio";
it("reads only the selected workspace and checks the current grant on every refresh", async () => {
  if (!env.DIRECTORY) throw new Error("Missing directory");
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const person = await directory.addPerson({ name: "Designer", workspaces: 0 });
  const cookie = await signIn(directory, person.id);
  const headers = { cookie };
  const post = async (operation: string, body: object) => {
    const r = await visit(`/w/studio/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Owner ${env.OWNER_TOKEN}` },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(200);
  };
  for (const topology of ["design", "hidden"])
    await post("apply_topology", {
      commandId: topology,
      topology,
      baseVersion: 0,
      document: { topology, teams: { printing: { editor: { role: "worker" } } } },
    });
  const role = { topology: "design", person: person.id, role: "admin" };
  await post("bind_role", { commandId: "grant", ...role });
  const called = vi.spyOn(WorkspaceObject.prototype, "treeFor");
  try {
    expect(await (await visit(path)).text()).not.toContain("printing");
    expect((await visit(path, { headers, method: "POST" })).status).toBe(405);
    for (const query of ["&workspace=other", "&position=", "&other=studio"])
      expect((await visit(path + query, { headers })).status).toBe(400);
    expect(called).not.toHaveBeenCalled();
    // Finish pending reports before measuring. Recreate the unfinished scan
    // separately so alarm timing cannot choose the expected query count.
    await runDurableObjectAlarm(env.WORKSPACE.getByName("studio"));
    for (let left = 3; left > 0; left--) {
      if (!(await runDurableObjectAlarm(directory))) break;
    }
    const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    await runInDurableObject(directory, async (_, state) => {
      const sql = state.storage.sql;
      expect(await state.storage.getAlarm()).toBeNull();
      expect(sql.exec("SELECT 1 FROM inbox_report WHERE state='pending'").toArray()).toHaveLength(0);
      expect(sql.exec("SELECT scanned FROM inbox_fill WHERE singleton=1").one().scanned).toBe(1);
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (statement: string, ...args: SqlStorageValue[]) => {
          const cursor = exec(statement, ...args);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    const answer = await visit(path, { headers });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toContain("no-store");
    const html = await answer.text();
    expect(html).toContain("printing");
    expect(html).not.toContain(">hidden<");
    expect(called).toHaveBeenCalledTimes(1);
    const totals = () => [
      cursors.length,
      cursors.reduce((n, c) => n + c.rowsRead, 0),
      cursors.reduce((n, c) => n + c.rowsWritten, 0),
    ];
    expect(totals()).toEqual([13, 73, 0]);
    await runInDurableObject(directory, async (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE inbox_fill SET scanned=0 WHERE singleton=1");
      expect(sql.exec("SELECT scanned FROM inbox_fill WHERE singleton=1").one().scanned).toBe(0);
    });
    cursors.length = 0;
    const scanning = await visit(path, { headers });
    expect(scanning.status).toBe(200);
    expect(await scanning.text()).toContain("printing");
    expect(totals()).toEqual([12, 72, 0]);
    expect(called).toHaveBeenCalledTimes(2);
    const link = /position=([A-Za-z0-9_-]+)/.exec(html)?.[1];
    if (!link) throw new Error("No position link");
    await post("unbind_role", { commandId: "remove", ...role });
    const refreshed = await visit(`${path}&position=${link}`, { headers });
    expect(refreshed.status).toBe(303);
    expect(refreshed.headers.get("location")).toBe("/workspaces");
    expect(await refreshed.text()).toBe("");
    expect(called).toHaveBeenCalledTimes(3);
  } finally {
    called.mockRestore();
  }
}, 20000);
