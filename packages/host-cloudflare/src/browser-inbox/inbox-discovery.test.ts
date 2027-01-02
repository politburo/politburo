import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { DIRECTORY_NAME } from "../directory-object/directory-object.ts";
import { inboxCandidates } from "../directory-object/inbox-candidates.ts";
import type { MembershipReport } from "../workspace-object/membership-report.ts";
import { type Directory, serveInbox } from "./browser-inbox.ts";
import { InboxReports } from "./reports.ts";

const ORIGIN = "https://politburo.invalid";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER = `Owner ${required(env.OWNER_TOKEN, "OWNER_TOKEN")}`;
async function post<T = unknown>(
  workspace: string,
  operation: string,
  body: unknown,
  authorization = OWNER,
): Promise<T> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    }),
  );
  if (response.status !== 200) throw new Error(`${operation} refused (${response.status})`);
  const answer: { result: T } = await response.json();
  return answer.result;
}

const object = (workspace: string) => env.WORKSPACE.getByName(workspace);

async function apply(name: string) {
  await post(name, "apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM });
}
it("wakes ten workspaces during discovery and only the viewer's one after fill", async () => {
  if (!env.DIRECTORY) throw new Error("Missing test directory");
  const stub = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const names = Array.from({ length: 10 }, (_, i) => `mail-${i}`);
  const target = "mail-4";
  const viewer = await stub.addPerson({ name: "Reader", workspaces: 0 });
  const role = { person: viewer.id, topology: "build", role: "admin" };
  for (const name of names) {
    await apply(name);
    await runDurableObjectAlarm(object(name));
  }
  const calls: string[] = [];
  const host: Directory = {
    session: async () => ({ id: "example", person: viewer.id }),
    candidates: async (person) =>
      runInDurableObject(stub, (instance) =>
        instance.storage.transaction(async (tx) => ({ ...(await inboxCandidates(tx, person)), owner: false })),
      ),
    turns: new Map(),
    reports: new InboxReports(),
    workspaces: {
      getByName(name) {
        calls.push(name);
        return object(name);
      },
    },
  };
  const read = async (query = "") => {
    calls.length = 0;
    return (await serveInbox(new Request(`${ORIGIN}/workspaces${query}`), host)).text();
  };
  await post(target, "bind_role", { ...role, commandId: "grant" });
  expect(await object(target).admitsViewer(viewer.id)).toBe(true);
  const reports: MembershipReport[] = [];
  await runInDurableObject(object(target), async (instance, state) => {
    async function receiveMembership(report: MembershipReport) {
      reports.push(report);
      await stub.receiveMembership(report);
      throw new Error("Lost acknowledgement");
    }
    Object.defineProperty(instance, "env", {
      configurable: true,
      value: { ...env, DIRECTORY: { idFromName: () => DIRECTORY_NAME, get: () => ({ receiveMembership }) } },
    });
    await instance.alarm();
    expect(state.storage.sql.exec("SELECT due_at FROM due WHERE kind='membership'").toArray()).toHaveLength(1);
  });
  const grant = reports[0];
  if (!grant) throw new Error("Missing grant");
  expect(await stub.receiveMembership(grant)).toBe(grant.revision);
  await evictDurableObject(object(target));
  await runInDurableObject(object(target), async (instance, state) => {
    state.storage.sql.exec("UPDATE due SET due_at=1 WHERE kind='membership'");
    await instance.alarm();
  });
  // Replay the same viewer and the same ten applied workspaces either
  // side of the scan. Evict first so the recorded calls require wakes.
  await runInDurableObject(stub, async (_, state) => {
    await state.storage.deleteAlarm();
    state.storage.sql.exec("DELETE FROM inbox_fill");
  });
  for (const name of names) await evictDurableObject(object(name));
  expect(await read()).toContain("0 unread, and some workspaces haven’t answered");
  expect(calls.slice().sort()).toEqual(names);
  for (let i = 0; i < 3; i++) await runInDurableObject(stub, (instance) => instance.alarm());
  for (const name of names) await evictDurableObject(object(name));
  const settled = await read();
  expect(calls).toEqual([target]);
  expect(settled).not.toContain("0 unread");
  expect(settled).not.toContain("Older workspaces");
  expect(settled).not.toContain("mail-5");
  // Count SQL writes separately from calls. The test session is fixed,
  // and grant delivery and the scan have already finished.
  const writes = () =>
    Promise.all([
      runInDurableObject(stub, (_, state) => state.storage.sql.exec("SELECT total_changes() AS n").one().n),
      runInDurableObject(object(target), (_, state) => state.storage.sql.exec("SELECT total_changes() AS n").one().n),
    ]);
  const warm = await writes();
  await read();
  expect(await writes()).toEqual(warm);
  await read("?retry=1");
  expect(calls).toEqual([target]);
  expect(await writes()).toEqual(warm);
  await read("?workspace=mail-5");
  expect(calls).toEqual([]);
  await post(target, "close_workspace", { commandId: "close" });
  expect(await read()).toContain(target);
  await post(target, "open_workspace", { commandId: "open" });
  await post(target, "unbind_role", { ...role, commandId: "remove" });
  // A stale pair cannot restore access between list and detail.
  const refused = await read("?in=mail-4&delivery=copy");
  expect(refused).toContain("This message is unavailable.");
  expect(refused).not.toContain("mail-4");
  await runDurableObjectAlarm(object(target));
  expect(await stub.receiveMembership(grant)).toBeGreaterThan(grant.revision);
  await read();
  expect(calls).toEqual([]);
}, 30000);

it("finds an unlisted older workspace's escalation on the next named contact", async () => {
  if (!env.DIRECTORY) throw new Error("Missing test directory");
  const stub = env.DIRECTORY.getByName(DIRECTORY_NAME);
  const name = "older-mail";
  const person = required(env.OWNER_PERSON_ID, "OWNER_PERSON_ID");
  const { positions } = await post<{ positions: { id: string }[] }>(name, "apply_topology", {
    commandId: "apply",
    topology: "build",
    baseVersion: 0,
    document: TEAM,
  });
  const issued = await post<{ code: string }>(name, "issue_enrolment_code", {
    commandId: "issue",
    topology: "build",
    position: positions[0]?.id,
  });
  const session = await post<{ token: string }>(name, "report_in", { commandId: "join", code: issued.code }, "");
  await post(
    name,
    "send",
    {
      commandId: "escalation",
      topology: "build",
      kind: "inform",
      body: "Need a decision",
      to: { kind: "person_role", role: "owner" },
    },
    `Bearer ${session.token}`,
  );
  await runDurableObjectAlarm(object(name));
  await runInDurableObject(object(name), (_, state) => {
    state.storage.sql.exec("DELETE FROM membership_report");
  });
  await runInDurableObject(stub, async (instance, state) => {
    state.storage.sql.exec("DELETE FROM inbox_membership WHERE workspace=?", name);
    state.storage.sql.exec("DELETE FROM inbox_report WHERE workspace=?", name);
    state.storage.sql.exec("DELETE FROM workspaces WHERE name=?", name);
    await instance.alarm();
  });
  const scope = () =>
    runInDurableObject(stub, (instance) => instance.storage.transaction((tx) => inboxCandidates(tx, person)));
  const initial = await scope();
  expect(initial.settled).toBe(true);
  expect(initial.names).not.toContain(name);
  expect(await object(name).admitsViewer(person)).toBe(true);
  await runDurableObjectAlarm(object(name));
  expect(await scope()).toEqual({ settled: true, names: [...initial.names, name].sort() });
  const inbox = await object(name).inboxFor({ caller: { kind: "person", id: person } });
  expect(inbox?.unread).toBe(1);
});
