import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { bindRole, commandId, handle, instant, topologyName } from "@politburo/core";
import { expect, it, vi } from "vitest";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { WAKE_AT_KEY } from "../object-wake/object-wake.ts";
import type { MembershipReport } from "./membership-report.ts";
import type { WorkspaceObject } from "./workspace-object.ts";

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER = `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
const OWNER_ID = required(env.OWNER_PERSON_ID, "OWNER_PERSON_ID");

async function post(workspace: string, operation: string, body: unknown): Promise<number> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: OWNER },
      body: JSON.stringify(body),
    }),
  );
  await response.body?.cancel();
  return response.status;
}

const object = (workspace: string) => env.WORKSPACE.getByName(workspace);

async function apply(name: string) {
  expect(
    await post(name, "apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM }),
  ).toBe(200);
}
function receiver(instance: WorkspaceObject, receiveMembership: (report: MembershipReport) => Promise<number>) {
  Object.defineProperty(instance, "env", {
    configurable: true,
    value: { ...env, DIRECTORY: { idFromName: () => DIRECTORY_NAME, get: () => ({ receiveMembership }) } },
  });
}
const mark = "SELECT due_at FROM due WHERE kind='membership'";
const scheduled = "SELECT workspace,scheduled_revision FROM membership_report";
function rows(name: string, sql: string) {
  return runInDurableObject(object(name), (instance) => instance.storage.transaction((tx) => tx.query(sql, [])));
}

it("commits one report with first apply, delivers after eviction and does not requeue a warm read", async () => {
  const name = "initial-membership";
  await apply(name);
  const events = await rows(name, "SELECT sequence FROM events WHERE type='RoleBound'");
  expect(await rows(name, scheduled)).toEqual([{ workspace: name, scheduled_revision: events[0]?.sequence }]);
  expect(await rows(name, mark)).toHaveLength(1);
  await evictDurableObject(object(name));
  expect(await runDurableObjectAlarm(object(name))).toBe(true);
  expect(await rows(name, mark)).toEqual([]);
  if (!env.DIRECTORY) throw new Error("Missing directory");
  const directory = env.DIRECTORY.getByName(DIRECTORY_NAME);
  await runInDurableObject(directory, (_instance, state) => {
    expect(state.storage.sql.exec("SELECT person FROM inbox_membership WHERE workspace=?", name).toArray()).toEqual([
      { person: OWNER_ID },
    ]);
  });
  expect(await object(name).admitsViewer(OWNER_ID)).toBe(true);
  expect(await rows(name, mark)).toEqual([]);
});

it("rolls back a role change if its membership mark cannot be stored", async () => {
  const name = "membership-atomic";
  await apply(name);
  await runDurableObjectAlarm(object(name));
  const before = await rows(name, scheduled);
  const count = await rows(name, "SELECT count(*) AS n FROM events");
  await rows(
    name,
    "CREATE TRIGGER reject_mark BEFORE INSERT ON due WHEN NEW.kind='membership' BEGIN SELECT RAISE(ABORT,'cannot mark'); END",
  );
  const change = { commandId: "grant", person: "guest", topology: "build", role: "admin" };
  const fault = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await post(name, "bind_role", change)).toBe(500);
  } finally {
    fault.mockRestore();
  }
  expect(await rows(name, scheduled)).toEqual(before);
  expect(await rows(name, "SELECT count(*) AS n FROM events")).toEqual(count);
  expect(await rows(name, mark)).toEqual([]);
  await rows(name, "DROP TRIGGER reject_mark");
  // The outcome is written after the wake request. A later failure must undo both.
  await rows(
    name,
    "CREATE TRIGGER reject_outcome BEFORE INSERT ON command_outcomes BEGIN SELECT RAISE(ABORT,'interrupted'); END",
  );
  const interrupted = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await post(name, "bind_role", change)).toBe(500);
  } finally {
    interrupted.mockRestore();
  }
  expect(await rows(name, scheduled)).toEqual(before);
  expect(await rows(name, mark)).toEqual([]);
  await runInDurableObject(object(name), async (_instance, state) => {
    expect(await state.storage.get(WAKE_AT_KEY)).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
  await rows(name, "DROP TRIGGER reject_outcome");
  expect(await post(name, "bind_role", change)).toBe(200);
  expect(await rows(name, mark)).toHaveLength(1);
});

for (const failure of [false, true])
  it(`preserves a newer revision while the directory ${failure ? "fails" : "acknowledges"} an earlier one`, async () => {
    const name = failure ? "membership-race-failed" : "membership-race-ok";
    await apply(name);
    await runInDurableObject(object(name), async (instance, state) => {
      const original = state.storage.sql.exec(mark).toArray();
      const now = instant(Number(original[0]?.due_at));
      const topology = topologyName("build");
      const id = commandId("concurrent");
      if (!now.ok || !topology.ok || !id.ok) throw new Error("Bad fixture");
      let changed = false;
      let calls = 0;
      receiver(instance, async (report) => {
        calls++;
        // A real role change must commit during delivery. Keep the same
        // millisecond so comparing due times alone would lose the new mark.
        const grant = await handle(instance.storage, {
          handler: bindRole,
          context: { now: now.value, newId: () => crypto.randomUUID() },
          command: {
            commandId: id.value,
            topology: topology.value,
            person: "guest",
            role: "admin",
            boundBy: { kind: "person", id: OWNER_ID },
          },
        });
        changed = grant.ok;
        if (failure) throw new Error("Unavailable");
        return report.revision;
      });
      await instance.alarm();
      expect(calls).toBe(1);
      expect(changed).toBe(true);
      expect(state.storage.sql.exec(mark).toArray()).toEqual(original);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

it("retries only membership while closed even behind unrelated overdue work, stops, then reopens", async () => {
  const name = "membership-closed";
  await apply(name);
  expect(await post(name, "close_workspace", { commandId: "close" })).toBe(200);
  await runInDurableObject(object(name), async (instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO due VALUES ('returns','other',1)");
    const other = "SELECT due_at FROM due WHERE kind='returns'";
    let calls = 0;
    receiver(instance, async (report) => {
      if (++calls === 1) throw new Error("Unavailable");
      return report.revision;
    });
    const before = Date.now();
    await instance.alarm();
    expect(calls).toBe(1);
    const retry = sql.exec(mark).one().due_at;
    expect(retry).toBeGreaterThan(before);
    expect(await state.storage.get(WAKE_AT_KEY)).toBe(retry);
    expect(sql.exec(other).toArray()).toEqual([{ due_at: 1 }]);
    sql.exec("UPDATE due SET due_at=1 WHERE kind='membership'");
    await state.storage.put(WAKE_AT_KEY, 1);
    await instance.alarm();
    expect(calls).toBe(2);
    expect(sql.exec(mark).toArray()).toEqual([]);
    expect(sql.exec(other).toArray()).toEqual([{ due_at: 1 }]);
    expect(await state.storage.getAlarm()).toBeNull();
  });
  await evictDurableObject(object(name));
  expect(await post(name, "open_workspace", { commandId: "reopen" })).toBe(200);
  expect(await runDurableObjectAlarm(object(name))).toBe(true);
  expect(await rows(name, "SELECT * FROM due WHERE kind='returns'")).toEqual([]);
});

it("reconciles a pre-upgrade workspace on first applied open and a later missed revision", async () => {
  const name = "membership-existing";
  await apply(name);
  await runDurableObjectAlarm(object(name));
  const expected = await rows(name, scheduled);
  await rows(name, "DELETE FROM membership_report");
  await evictDurableObject(object(name));
  expect(await object(name).admitsViewer(OWNER_ID)).toBe(true);
  expect(await rows(name, scheduled)).toEqual(expected);
  expect(await rows(name, mark)).toHaveLength(1);
  await runDurableObjectAlarm(object(name));
  await rows(name, "UPDATE membership_report SET scheduled_revision=0");
  expect(await object(name).admitsViewer(OWNER_ID)).toBe(true);
  expect(await rows(name, scheduled)).toEqual(expected);
  expect(await rows(name, mark)).toHaveLength(1);
});

it("uses the retained identity on an unnamed alarm and never guesses one without it", async () => {
  const name = "membership-bare";
  await apply(name);
  await evictDurableObject(object(name));
  await runInDurableObject(object(name), async (instance, state) => {
    Object.defineProperty(instance, "ctx", { value: { id: env.WORKSPACE.newUniqueId(), storage: state.storage } });
    const seen: MembershipReport[] = [];
    receiver(instance, async (report) => {
      seen.push(report);
      return report.revision;
    });
    await instance.alarm();
    expect(seen).toMatchObject([{ workspace: name, people: [OWNER_ID] }]);
    expect(state.storage.sql.exec(mark).toArray()).toEqual([]);
    state.storage.sql.exec("DELETE FROM membership_report");
    state.storage.sql.exec("INSERT INTO due VALUES ('membership','workspace',1)");
    await state.storage.put(WAKE_AT_KEY, 1);
    await instance.alarm();
    expect(seen).toHaveLength(1);
    expect(state.storage.sql.exec(mark).one().due_at).toBeGreaterThan(Date.now());
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
});

it("coalesces changes, keeps an unmatched acknowledgement due and sends the latest holders", async () => {
  const name = "membership-coalesce";
  await apply(name);
  const change = { person: "guest", topology: "build", role: "admin" };
  expect(await post(name, "bind_role", { ...change, commandId: "grant" })).toBe(200);
  expect(await post(name, "unbind_role", { ...change, commandId: "remove" })).toBe(200);
  const latest = await rows(name, "SELECT MAX(sequence) AS revision FROM events WHERE type='RoleUnbound'");
  expect(await rows(name, mark)).toHaveLength(1);
  await runInDurableObject(object(name), async (instance, state) => {
    const seen: MembershipReport[] = [];
    receiver(instance, async (report) => {
      seen.push(report);
      return report.revision - 1;
    });
    await instance.alarm();
    expect(seen).toEqual([{ workspace: name, people: [OWNER_ID], revision: latest[0]?.revision }]);
    expect(state.storage.sql.exec(mark).one().due_at).toBeGreaterThan(Date.now());
  });
});

it("finds the latest removal across topology churn even when the last topology sorts later", async () => {
  const name = "membership-churn";
  await apply(name);
  const change = { person: "guest", topology: "build", role: "admin" };
  expect(await post(name, "bind_role", { ...change, commandId: "grant" })).toBe(200);
  expect(
    await post(name, "apply_topology", {
      commandId: "other",
      topology: "zulu",
      baseVersion: 0,
      document: { ...TEAM, topology: "zulu" },
    }),
  ).toBe(200);
  const prior = await rows(name, scheduled);
  expect(await post(name, "unbind_role", { ...change, commandId: "remove" })).toBe(200);
  const removal = await rows(name, "SELECT sequence FROM events WHERE type='RoleUnbound'");
  expect(
    await post(name, "apply_topology", {
      commandId: "reapply",
      topology: "zulu",
      baseVersion: 1,
      document: { ...TEAM, topology: "zulu", teams: { ...TEAM.teams, more: { lead: { role: "lead" } } } },
    }),
  ).toBe(200);
  await runDurableObjectAlarm(object(name));
  // Simulate a binary that did not mark the removal. The following topology
  // edit is newer than the removal but is not a role event.
  await runInDurableObject(object(name), (_instance, state) => {
    state.storage.sql.exec("UPDATE membership_report SET scheduled_revision=?", Number(prior[0]?.scheduled_revision));
  });
  await evictDurableObject(object(name));
  expect(await object(name).admitsViewer("guest")).toBe(false);
  expect(await rows(name, scheduled)).toEqual([{ workspace: name, scheduled_revision: removal[0]?.sequence }]);
  await runInDurableObject(object(name), async (instance) => {
    const sent: MembershipReport[] = [];
    receiver(instance, async (report) => {
      sent.push(report);
      return report.revision;
    });
    await instance.alarm();
    expect(sent).toEqual([{ workspace: name, revision: removal[0]?.sequence, people: [OWNER_ID] }]);
  });
});

it("repairs a lost membership wake on a named open even when closed", async () => {
  const name = "membership-repair";
  await apply(name);
  expect(await post(name, "close_workspace", { commandId: "close" })).toBe(200);
  await runInDurableObject(object(name), async (instance, state) => {
    Object.defineProperty(instance, "env", { value: { ...env, DIRECTORY: undefined } });
    await instance.alarm();
    expect(state.storage.sql.exec(mark).toArray()).toHaveLength(1);
    expect(await state.storage.getAlarm()).toBeNull();
    expect(await state.storage.get(WAKE_AT_KEY)).toBeUndefined();
  });
  await evictDurableObject(object(name));
  await object(name).admitsViewer(OWNER_ID);
  expect(await runDurableObjectAlarm(object(name))).toBe(true);
  expect(await rows(name, mark)).toEqual([]);
});

async function grantGuest(storage: DurableObjectStorageAdapter) {
  const now = instant(Date.now());
  const topology = topologyName("build");
  const id = commandId("guest-grant");
  if (!now.ok || !topology.ok || !id.ok) throw new Error("Bad fixture");
  const grant = await handle(storage, {
    handler: bindRole,
    context: { now: now.value, newId: () => crypto.randomUUID() },
    command: {
      commandId: id.value,
      topology: topology.value,
      person: "guest",
      role: "admin",
      boundBy: { kind: "person", id: OWNER_ID },
    },
  });
  expect(grant.ok).toBe(true);
}

it("advances a missed grant from the retained identity on a bare alarm", async () => {
  const name = "membership-retained";
  await apply(name);
  await runInDurableObject(object(name), async (_, state) => {
    await grantGuest(new DurableObjectStorageAdapter(state.storage));
  });
  await evictDurableObject(object(name));
  await runInDurableObject(object(name), async (instance, state) => {
    Object.defineProperty(instance, "ctx", { value: { id: env.WORKSPACE.newUniqueId(), storage: state.storage } });
    const latest = state.storage.sql
      .exec("SELECT MAX(sequence) AS revision FROM events WHERE type='RoleBound'")
      .one().revision;
    expect(latest).toBeGreaterThan(Number(state.storage.sql.exec(scheduled).one().scheduled_revision));
    const sent: MembershipReport[] = [];
    receiver(instance, async (report) => {
      sent.push(report);
      return report.revision;
    });
    await instance.alarm();
    expect(sent).toEqual([{ workspace: name, revision: latest, people: expect.arrayContaining(["guest", OWNER_ID]) }]);
    expect(state.storage.sql.exec(mark).toArray()).toEqual([]);
  });
});

it("times out the directory, runs overdue returns and ignores a late answer after a new grant", async () => {
  const name = "membership-timeout";
  await apply(name);
  const late = Promise.withResolvers<number>();
  let revision = 0;
  await runInDurableObject(object(name), async (instance, state) => {
    state.storage.sql.exec("INSERT INTO due VALUES ('returns','other',1)");
    receiver(instance, async (report) => {
      revision = report.revision;
      return late.promise;
    });
    const running = instance.alarm();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const limit = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 3500);
      });
      expect(await Promise.race([running.then(() => true), limit])).toBe(true);
      expect(revision).toBeGreaterThan(0);
      expect(state.storage.sql.exec("SELECT * FROM due WHERE kind='returns'").toArray()).toEqual([]);
      const retry = state.storage.sql.exec(mark).one().due_at;
      expect(retry).toBeGreaterThan(Date.now());
      expect(await state.storage.get(WAKE_AT_KEY)).toBe(retry);
    } catch (error) {
      late.resolve(revision);
      await running;
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    await grantGuest(instance.storage);
    late.resolve(revision);
    await Promise.resolve();
    expect(state.storage.sql.exec(scheduled).one().scheduled_revision).toBeGreaterThan(revision);
    expect(state.storage.sql.exec(mark).toArray()).toHaveLength(1);
  });
});

it("runs first membership and overdue returns together without advancing a later return", async () => {
  const name = "membership-simultaneous";
  await apply(name);
  const later = Date.now() + 30_000;
  await runInDurableObject(object(name), async (_, state) => {
    const sql = state.storage.sql;
    expect(sql.exec(mark).toArray()).toHaveLength(1);
    sql.exec("INSERT INTO due VALUES ('returns','overdue',1),('returns','future',?)", later);
    expect(await state.storage.getAlarm()).toBeLessThan(later);
  });
  expect(await runDurableObjectAlarm(object(name))).toBe(true);
  await runInDurableObject(object(name), async (_, state) => {
    expect(state.storage.sql.exec(mark).toArray()).toEqual([]);
    expect(state.storage.sql.exec("SELECT stream_id,due_at FROM due WHERE kind='returns'").toArray()).toEqual([
      { stream_id: "future", due_at: later },
    ]);
    expect(await state.storage.get(WAKE_AT_KEY)).toBe(later);
    expect(await state.storage.getAlarm()).toBe(later);
  });
});

for (const matches of [true, false]) {
  it(`does not rearm an in-flight closed report on a named read (matched: ${matches})`, async () => {
    const name = matches ? "membership-covered" : "membership-covered-retry";
    await apply(name);
    expect(await post(name, "close_workspace", { commandId: "close" })).toBe(200);
    await runInDurableObject(object(name), async (instance, state) => {
      let opened = false;
      receiver(instance, async (report) => {
        await instance.admitsViewer(OWNER_ID);
        opened = true;
        return matches ? report.revision : report.revision - 1;
      });
      await instance.alarm();
      expect(opened).toBe(true);
      const next = await state.storage.getAlarm();
      if (matches) expect(next).toBeNull();
      else {
        expect(next).toBeGreaterThan(Date.now());
        expect(next).toBe(state.storage.sql.exec(mark).one().due_at);
      }
    });
  });
}
