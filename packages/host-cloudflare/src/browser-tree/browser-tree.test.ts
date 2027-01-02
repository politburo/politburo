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
    const historyReads: typeof cursors = [];
    const catalogReads: typeof cursors = [];
    await runInDurableObject(directory, async (_, state) => {
      const sql = state.storage.sql;
      expect(await state.storage.getAlarm()).toBeNull();
      expect(sql.exec("SELECT 1 FROM inbox_report WHERE state='pending'").toArray()).toHaveLength(0);
      expect(sql.exec("SELECT scanned FROM inbox_fill WHERE singleton=1").one().scanned).toBe(1);
      // Recreate production step 9 before counting the upgrade separately.
      sql.exec("DROP TABLE push_device");
      sql.exec("DROP TABLE push_signing");
      sql.exec("DELETE FROM directory_schema_steps WHERE step=10");
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (statement: string, ...args: SqlStorageValue[]) => {
          const cursor = exec(statement, ...args);
          if (/^SELECT .* FROM directory_schema_steps/i.test(statement)) historyReads.push(cursor);
          if (/sqlite_(master|schema)/i.test(statement)) catalogReads.push(cursor);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    const totals = () => [
      cursors.length,
      cursors.reduce((n, c) => n + c.rowsRead, 0),
      cursors.reduce((n, c) => n + c.rowsWritten, 0),
    ];
    const upgrade = await visit(path, { headers });
    expect(upgrade.status).toBe(200);
    expect(await upgrade.text()).toContain("printing");
    expect(totals()).toEqual([17, 86, 9]);
    expect(called).toHaveBeenCalledTimes(1);
    called.mockClear();
    cursors.length = 0;
    const answer = await visit(path, { headers });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toContain("no-store");
    const html = await answer.text();
    expect(html).toContain("printing");
    expect(html).not.toContain(">hidden<");
    expect(called).toHaveBeenCalledTimes(1);
    expect(totals()).toEqual([13, 82, 0]);
    await runInDurableObject(directory, async (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE inbox_fill SET scanned=0 WHERE singleton=1");
      expect(sql.exec("SELECT scanned FROM inbox_fill WHERE singleton=1").one().scanned).toBe(0);
    });
    cursors.length = 0;
    const scanning = await visit(path, { headers });
    expect(scanning.status).toBe(200);
    expect(await scanning.text()).toContain("printing");
    expect(totals()).toEqual([12, 81, 0]);
    expect(called).toHaveBeenCalledTimes(2);
    const link = /position=([A-Za-z0-9_-]+)/.exec(html)?.[1];
    if (!link) throw new Error("No position link");
    for (const suffix of [`&position=${link}`, `&with=me&topology=design&position=${link}`]) {
      cursors.length = 0;
      const selected = await visit(path + suffix, { headers });
      expect(selected.status).toBe(200);
      await selected.text();
      expect(totals()).toEqual([12, 81, 0]);
    }
    // Upgrade, settled refresh, unfinished scan and both selected positions.
    expect(historyReads.map((cursor) => cursor.rowsRead)).toEqual([9, 10, 10, 10, 10]);
    expect(catalogReads.map((cursor) => cursor.rowsRead)).toEqual([66, 66, 66, 66, 66]);
    const withMe = `${path}&with=me&topology=design&team=printing`;
    const thread = await visit(withMe, { headers });
    expect(await thread.text()).toContain("No messages with this team.");
    for (const query of ["topology=hidden", "topology=design&team=other", "topology=design&position=missing"]) {
      const missing = await visit(`${path}&with=me&${query}`, { headers });
      expect(await missing.text()).not.toContain("No messages");
    }
    const wrong = await visit(`${withMe}&history=${"b".repeat(64)}:43:21`, { headers });
    expect(wrong.status).toBe(303);
    await post("unbind_role", { commandId: "remove", ...role });
    const refreshed = await visit(`${path}&position=${link}`, { headers });
    expect(refreshed.status).toBe(303);
    expect(refreshed.headers.get("location")).toBe("/workspaces");
    expect(await refreshed.text()).toBe("");
    expect((await visit(withMe, { headers })).status).toBe(303);
    expect(called).toHaveBeenCalledTimes(11);
  } finally {
    called.mockRestore();
  }
}, 20000);
