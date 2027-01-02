import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type ReplyRequest,
  replyRequest,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { SESSIONS_HEADER, SESSIONS_READS } from "../http-route/http-route.ts";
import { LISTENER_WINDOW } from "../last-heard/last-heard.ts";
import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import { closeWorkspace } from "../workspace-closing/workspace-closing-handlers.ts";
import type { PersonalInboxRead } from "./personal-inbox.ts";

let world: HttpWorld;
const owner = { person: "test-owner" };
const viewer = { kind: "person", id: "viewer" } as const;
const scope = { workspace: "one", caller: viewer };
const role = { topology: "build", person: viewer.id, role: "admin" };
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn(owner.person, "owner");
  world.host.identity.signIn("test-viewer", viewer.id);
});
afterEach(() => world.dispose());

async function team(topology = "build") {
  const document = { topology, teams: { app: { lead: { role: "lead" }, spare: { role: "worker" } } } };
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post("apply_topology", { topology, commandId: `apply-${topology}`, baseVersion: 0, document }, owner),
    ),
  );
  const lead = applied.positions.find((p) => p.key === "app/lead")?.id;
  const spare = applied.positions.find((p) => p.key === "app/spare")?.id;
  if (!lead || !spare) throw new Error("Missing positions");
  const report = async (id: string, position = lead) => {
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(await world.post("issue_enrolment_code", { topology, position, commandId: `issue-${id}` }, owner)),
    );
    return reportedInAnswer.parse(resultOf(await world.post("report_in", { code, commandId: `join-${id}` })));
  };
  const first = await report(topology);
  const send = async (id: string, now = 10000, recipient = "admin") =>
    sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            topology,
            commandId: id,
            to: { kind: "person_role", role: recipient },
            kind: "inform",
            reference: "urn:sample",
            body: id,
          },
          { authorization: `Bearer ${first.token}`, now },
        ),
      ),
    );
  return { lead, spare, send, report, session: { authorization: `Bearer ${first.token}` } };
}
async function bind(commandId = "add", topology = "build") {
  resultOf(await world.post("bind_role", { ...role, topology, commandId }, owner));
}
function read(request: PersonalInboxRead = scope, queries: string[] = [], plans?: string[]) {
  return world.core((core, host) =>
    core.readPersonalInbox({ storage: observed(host.storage, queries, plans) }, request),
  );
}
function observed(source: Storage, queries: string[], plans?: string[]): Storage {
  return {
    transaction: (work) =>
      source.transaction((tx) =>
        work({
          exec: async () => {
            throw new Error("Inbox read wrote storage");
          },
          query: async (sql, params) => {
            if (
              plans &&
              (sql.includes("SELECT i.*") || sql.includes("SELECT r.*") || sql.includes("FROM last_heard"))
            ) {
              for (const row of await tx.query(`EXPLAIN QUERY PLAN ${sql}`, params)) plans.push(String(row.detail));
            }
            if (sql.includes("FROM last_heard")) queries.push(`contacts ${params[0]}`);
            queries.push(params[0] === "position" || params[0] === "topology" ? `${params[0]} stream` : sql);
            return tx.query(sql, params);
          },
        }),
      ),
  };
}
function select(delivery: string, { id = viewer.id, queries = [] }: { id?: string; queries?: string[] } = {}) {
  return world.core((core, host) =>
    core.readPersonalDelivery(
      { storage: observed(host.storage, queries) },
      {
        workspace: scope.workspace,
        caller: { kind: "person", id },
        delivery: made(core.deliveryId(delivery)),
      },
    ),
  );
}
async function page(request: PersonalInboxRead = scope) {
  const result = await read(request);
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
describe("a person's inbox without handover", () => {
  it("hides other recipients and absent deliveries before reading bodies, and checks access again", async () => {
    const { send } = await team();
    await bind();
    const other = await send("theirs", 10000, "owner");
    const mine = await send("mine");
    const refused = { ok: false, error: { code: "mailbox_unknown" } };
    const queries: string[] = [];
    expect(await select(other.deliveries[0] ?? "", { queries })).toEqual(refused);
    expect(await select("absent", { queries })).toEqual(refused);
    expect(queries.join(" ")).not.toMatch(/message_bodies/i);
    resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
    const lost: string[] = [];
    expect(await select(mine.deliveries[0] ?? "", { queries: lost })).toEqual(refused);
    expect(lost.join(" ")).not.toMatch(/workspace_closed|inbox|message_bodies/i);
  });
  it("refuses missing, forbidden and removed access even after closure before mail or counts", async () => {
    const queries: string[] = [];
    const refused = { ok: false, error: { code: "mailbox_unknown" } };
    expect(await read(scope, queries)).toEqual(refused);
    const { send } = await team();
    expect(await read(scope, queries)).toEqual(refused);
    await bind();
    await send("private");
    resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
    expect(await read(scope, queries)).toEqual(refused);

    world.host.identity.ownDeployment(owner.person);
    resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
    expect(await read(scope, queries)).toEqual(refused);
    expect(queries.join(" ")).not.toMatch(/workspace_closed|inbox|message_bodies/i);
  });
  it("reads and chooses through a remaining role while closed, preserving the original stamp", async () => {
    const { send } = await team();
    await bind();
    await send("private");
    await team("other");
    await bind("other", "other");
    resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
    expect(await page()).not.toHaveProperty("closedAt");
    world.host.identity.ownDeployment(owner.person);
    resultOf(await world.post("close_workspace", { commandId: "close" }, { ...owner, now: 11000 }));
    const before = await world.log();
    const inbox = await page({ ...scope, topology: made(topologyName("build")) });
    expect(inbox).toMatchObject({
      closedAt: 11000,
      admissionTopology: "other",
      unread: 1,
      entries: [{ body: "private", topology: "build", state: "created" }],
    });
    expect(await world.log()).toEqual(before);
    const [entry] = inbox.entries;
    if (!entry) throw new Error("Missing entry");
    const selected = {
      ok: true,
      value: {
        admissionTopology: "other",
        closedAt: 11000,
        entry: { topology: "build", body: "private", state: "created" },
      },
    };
    expect(await select(entry.delivery)).toMatchObject(selected);
    expect(await select(entry.delivery)).toMatchObject(selected);
    expect(await world.log()).toEqual(before);
    expect(
      await world.core(
        (core, host, context) =>
          core.chooseDelivery(host, {
            context,
            command: {
              commandId: command("choose"),
              caller: { kind: "person", person: viewer.id },
              delivery: entry.delivery,
              topology: inbox.admissionTopology,
              expectedTopology: entry.topology,
              route: "choose",
            },
          }),
        12000,
      ),
    ).toEqual({ ok: true, value: undefined });
    expect(await select(entry.delivery)).toMatchObject({ ok: true, value: { entry: { state: "receipt_acked" } } });
    expect(await page()).toMatchObject({ unread: 0, entries: [{ state: "receipt_acked" }] });
  });
  it("lets a person acknowledge previously handed over mail while closed", async () => {
    const { send } = await team();
    await bind();
    const sent = await send("incoming");
    const mail = { topology: "build", delivery: sent.deliveries[0] };
    const from = { person: "test-viewer" };
    resultOf(await world.post("fetch", mail, from));
    world.host.identity.ownDeployment(owner.person);
    resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
    resultOf(await world.post("ack_receipt", { ...mail, commandId: "ack" }, from));
    expect(await page()).toMatchObject({ closedAt: 10000, unread: 0, entries: [{ state: "receipt_acked" }] });
  });
  it("keeps a reply waiting without waking work or letting the session collect until reopening", async () => {
    const { lead, send, session } = await team();
    await bind();
    const sent = await send("source");
    world.host.identity.ownDeployment(owner.person);
    resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
    const asked = world.host.wake.asked.length;
    const notices = world.host.notify.sent;
    const reply = async () =>
      sentAnswer.parse(
        resultOf(
          await world.post(
            "reply",
            {
              topology: "build",
              commandId: "answer",
              source: sent.deliveries[0],
              to: { kind: "session", position: lead, generation: 1 },
              kind: "inform",
              body: "answer",
            },
            { person: "test-viewer" },
          ),
        ),
      );
    const prior = world.host.pageHints.sent.length;
    const answer = await reply();
    expect(answer).toMatchObject({ closedAt: 10000 });
    expect(await reply()).toEqual(answer);
    expect(world.host.pageHints.sent.slice(prior)).toEqual(
      expect.arrayContaining([
        { person: viewer.id, kind: "read" },
        { person: viewer.id, kind: "mail" },
      ]),
    );
    expect(world.host.pageHints.sent).toHaveLength(prior + 2);
    expect(await page()).toMatchObject({ unread: 0, entries: [{ state: "receipt_acked" }] });
    const mail = { topology: "build", delivery: answer.deliveries[0] };
    expect(await world.post("fetch", mail, session)).toMatchObject({
      status: 403,
      body: { error: { code: "workspace_closed", stop: true } },
    });
    expect(world.host.wake.asked).toHaveLength(asked);
    expect(world.host.notify.sent).toEqual(notices);
    resultOf(await world.post("open_workspace", { commandId: "open" }, owner));
    expect(await page()).not.toHaveProperty("closedAt");
    expect(world.host.pageHints.sent.slice(prior + 2)).toContainEqual({ person: viewer.id, kind: "access" });
    expect(await reply()).toEqual({ message: answer.message, deliveries: answer.deliveries });
    expect(resultOf(await world.post("fetch", mail, session))).toMatchObject({ body: "answer" });
  });
  it.each([false, true])("checks closure after commit and hides it after role loss (%s)", async (remove) => {
    const { send, lead } = await team();
    await bind();
    const sent = await send("source");
    const asked = world.host.wake.asked.length;
    const notices = world.host.notify.sent;
    await world.core(async (core, host, context) => {
      const topology = made(topologyName("build"));
      const by = { kind: "person", id: "owner" } as const;
      const request = {
        context,
        command: {
          commandId: command("reply"),
          topology,
          source: made(core.deliveryId(sent.deliveries[0] ?? "")),
          sender: { kind: "person", person: viewer.id },
          to: { kind: "session", position: made(core.positionId(lead)), generation: 1 },
          kind: "inform",
          body: "answer",
        },
      } as const;
      let committed = false;
      const storage: Storage = {
        async transaction(work) {
          const result = await host.storage.transaction(work);
          if (!committed) {
            committed = true;
            if (remove)
              expect(
                await core.handle(host.storage, {
                  handler: core.unbindRole,
                  context,
                  command: {
                    commandId: command("remove"),
                    topology,
                    role: "admin",
                    person: viewer.id,
                    unboundBy: by,
                    counting: [by.id],
                  },
                }),
              ).toMatchObject({ ok: true });
            expect(
              await core.closeTheWorkspace(host, { context, command: { commandId: command("close"), closedBy: by } }),
            ).toMatchObject({ ok: true });
          }
          return result;
        },
      };
      const answer = await core.replyMessage({ ...host, storage }, request);
      expect(answer).toMatchObject({ ok: true });
      if (remove) expect(answer).not.toHaveProperty("value.closedAt");
      else expect(answer).toMatchObject({ value: { closedAt: 10000 } });
      expect(await core.replyMessage(host, request)).toEqual(
        remove ? { ok: false, error: { code: "mailbox_unknown" } } : answer,
      );
    });
    expect(world.host.wake.asked).toHaveLength(asked);
    expect(world.host.notify.sent).toEqual(notices);
    expect((await world.log()).filter((event) => event.type === "MessageStored")).toHaveLength(2);
  });
  it("reads New, handed over, received and done with the original sender after replacement", async () => {
    const { lead, send, report } = await team();
    await bind();
    await send("other", 10000, "owner");
    const sent = await send("mine");
    await report("later");
    const before = await world.log();
    const first = await page();
    expect(first).toMatchObject({
      unread: 1,
      more: false,
      entries: [
        {
          state: "created",
          sender: { kind: "position", position: lead, generation: 1 },
          key: "app/lead",
          body: "mine",
          reference: "urn:sample",
          message: sent.message,
          delivery: sent.deliveries[0],
          topology: "build",
        },
      ],
    });
    expect(await page()).toEqual(first);
    expect(await world.log()).toEqual(before);
    const from = { person: "test-viewer" };
    const mail = { topology: "build", delivery: sent.deliveries[0] };
    resultOf(await world.post("fetch", mail, from));
    expect(await page()).toMatchObject({ unread: 1, entries: [{ state: "handed_over" }] });
    expect(await page({ ...scope, segment: "open" })).toMatchObject({ entries: [{ state: "handed_over" }] });
    resultOf(await world.post("ack_receipt", { ...mail, commandId: "receipt" }, from));
    expect(await page()).toMatchObject({ unread: 0, entries: [{ state: "receipt_acked" }] });
    expect(await page({ ...scope, segment: "open" })).toMatchObject({ entries: [{ state: "receipt_acked" }] });
    const prior = world.host.pageHints.sent.length;
    const done = () => world.post("ack_processing", { ...mail, commandId: "done", outcome: "finished" }, from);
    resultOf(await done());
    expect(world.host.pageHints.sent.slice(prior)).toEqual([{ person: viewer.id, kind: "read" }]);
    resultOf(await done());
    expect(world.host.pageHints.sent).toHaveLength(prior + 1);
    expect(await page()).toMatchObject({ unread: 0, entries: [{ state: "done" }] });
  });
  it("filters each segment before limiting, keeping the whole unread count and separate cursors", async () => {
    const { send } = await team();
    await bind();
    const from = { person: "test-viewer" };
    for (const id of ["old", "middle", "recent", "last"]) {
      const sent = await send(id);
      if (id === "middle" || id === "recent") {
        const mail = { topology: "build", delivery: sent.deliveries[0] };
        resultOf(await world.post("fetch", mail, from));
        resultOf(await world.post("ack_receipt", { ...mail, commandId: `${id}-receipt` }, from));
        resultOf(await world.post("ack_processing", { ...mail, commandId: `${id}-done`, outcome: "finished" }, from));
      }
    }
    const other = await team("other");
    await bind("other", "other");
    await other.send("elsewhere");
    const filtered = { ...scope, topology: made(topologyName("build")), limit: 1 };
    const all = (await page(filtered)).entries[0]?.cursor;
    if (!all) throw new Error("Missing unfiltered cursor");
    for (const [segment, first, second, index] of [
      ["open", "last", "old", "inbox_open"],
      ["done", "recent", "middle", "inbox_by_mailbox"],
    ] as const) {
      const request = { ...filtered, segment };
      const plans: string[] = [];
      const top = await read(request, [], plans);
      if (!top.ok) throw new Error(top.error.code);
      expect(top.value).toMatchObject({ more: true, unread: 2, entries: [{ body: first }] });
      const before = top.value.entries[0]?.cursor;
      if (!before) throw new Error("Missing segment cursor");
      const older = await read({ ...request, before }, [], plans);
      expect(older).toMatchObject({ ok: true, value: { more: false, unread: 2, entries: [{ body: second }] } });
      expect(plans).toContain(`SEARCH i USING INDEX ${index} (mailbox=?)`);
      expect(plans).toContain(`SEARCH i USING INDEX ${index} (mailbox=? AND sequence<?)`);
      expect(plans.join(" ")).not.toContain("TEMP B-TREE");
      expect(plans.some((plan) => plan.includes("inbox_returns_by_mailbox"))).toBe(segment === "open");
      for (const crossed of [
        { ...request, before: all },
        { ...filtered, before },
        { ...filtered, before, segment: segment === "open" ? ("done" as const) : ("open" as const) },
      ])
        expect(await read(crossed)).toEqual({ ok: false, error: { code: "mailbox_unknown" } });
    }
    expect(await page({ ...scope, segment: "done" })).toMatchObject({ unread: 3 });
  });
  it("merges a person's own returns without counting them as New", async () => {
    const { send, spare } = await team();
    await bind();
    await send("incoming", 11000);
    const from = { person: "test-viewer" };
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            topology: "build",
            commandId: "out",
            to: { kind: "position", position: spare },
            kind: "direct",
            body: "sent",
          },
          from,
        ),
      ),
    );
    resultOf(
      await world.post(
        "apply_topology",
        {
          topology: "build",
          commandId: "remove",
          baseVersion: 1,
          document: { topology: "build", teams: { app: { lead: { role: "lead" } } } },
        },
        owner,
      ),
    );
    expect(await page()).toMatchObject({
      unread: 1,
      entries: [
        {
          state: "returned",
          message: sent.message,
          body: "sent",
          sentAt: 10000,
          returnedAt: 10000,
          reason: "no_session",
          taken: false,
          recipient: spare,
          key: "app/spare",
        },
        { state: "created" },
      ],
    });
    expect(await page({ ...scope, segment: "done" })).toMatchObject({ unread: 1, entries: [] });
    expect(await page({ ...scope, segment: "open" })).toMatchObject({
      unread: 1,
      entries: [{ state: "returned" }, { state: "created" }],
    });
    const notices = await page({ ...scope, now: made(instant(11000)) });
    expect(notices.entries[0]).not.toHaveProperty("currentSenderListening");
    const newest = await page({ ...scope, limit: 1 });
    expect(newest).toMatchObject({ more: true, entries: [{ state: "returned" }] });
    const delivery = sent.deliveries[0] ?? "";
    expect(await select(delivery)).toEqual({
      ok: true,
      value: { admissionTopology: "build", entry: newest.entries[0] },
    });
    const queries: string[] = [];
    expect(await select(delivery, { id: "owner", queries })).toEqual({ ok: false, error: { code: "mailbox_unknown" } });
    expect(queries.join(" ")).not.toMatch(/message_bodies/i);
    const before = newest.entries[0]?.cursor;
    if (!before) throw new Error("Missing return cursor");
    expect(await page({ ...scope, before })).toMatchObject({ more: false, entries: [{ body: "incoming" }] });
    expect((await page({ ...scope, caller: { kind: "person", id: "owner" } })).entries).toEqual([]);
  });
  it("reports the generation and receipt on mail returned from a replaced session", async () => {
    const { lead, report, session } = await team();
    await bind();
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            topology: "build",
            commandId: "session",
            to: { kind: "session", position: lead, generation: 1 },
            kind: "direct",
            reference: "urn:original",
            body: "work",
          },
          { person: "test-viewer" },
        ),
      ),
    );
    const mail = { topology: "build", delivery: sent.deliveries[0] };
    resultOf(await world.post("fetch", mail, session));
    resultOf(await world.post("ack_receipt", { ...mail, commandId: "taken" }, session));
    await report("second");
    await world.core((core, host, context) =>
      core.runDue(host, {
        context,
        passedOver: (passed) => {
          throw passed.error;
        },
      }),
    );
    expect(await page()).toMatchObject({
      unread: 0,
      entries: [
        {
          state: "returned",
          reason: "session_replaced",
          message: sent.message,
          recipient: lead,
          key: "app/lead",
          generation: 1,
          taken: true,
          reference: "urn:original",
        },
      ],
    });
  });
  it("scopes Older to the viewer, workspace and filter, preserving equal times and late arrivals", async () => {
    const first = await team();
    await bind();
    const other = await team("other");
    await bind("other", "other");
    await first.send("old");
    await other.send("middle");
    await first.send("latest");
    const top = await page({ ...scope, limit: 1 });
    expect(top).toMatchObject({ more: true, unread: 3, entries: [{ body: "latest" }] });
    const before = top.entries[0]?.cursor;
    if (!before) throw new Error("Missing cursor");
    await first.send("arrival", 11000);
    const build = made(topologyName("build"));
    expect(await page({ ...scope, before })).toMatchObject({
      more: false,
      unread: 4,
      entries: [{ body: "middle" }, { body: "old" }],
    });
    expect(await page({ ...scope, topology: build })).toMatchObject({
      unread: 3,
      entries: [{ body: "arrival" }, { body: "latest" }, { body: "old" }],
    });
    for (const changed of [
      { workspace: "two" },
      { topology: build },
      { caller: { kind: "person", id: "owner" } as const },
    ]) {
      expect(await read({ ...scope, ...changed, before })).toEqual({ ok: false, error: { code: "mailbox_unknown" } });
    }
    resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
    // The role in the other topology keeps the whole personal mailbox readable.
    // The stamp still names the original topology, even on the unfiltered page.
    expect(await page()).toMatchObject({
      unread: 4,
      entries: [
        { topology: "build", body: "arrival" },
        { topology: "build", body: "latest" },
        { topology: "other", body: "middle" },
        { topology: "build", body: "old" },
      ],
    });
    expect(await page({ ...scope, topology: build })).toMatchObject({
      unread: 3,
      entries: [{ body: "arrival" }, { body: "latest" }, { body: "old" }],
    });
  });
  it("accepts an Older cursor from the time-ordered inbox when time and sequence agree", async () => {
    const { send } = await team();
    await bind();
    await send("first", 10000);
    await send("second", 11000);
    const latest = (await world.log()).filter((event) => event.type === "DeliveryCreated").at(-1);
    if (!latest) throw new Error("Missing delivery");
    const before = {
      scope: await sha256Hex('["personal","one","viewer",null]'),
      at: made(instant(11000)),
      sequence: latest.sequence,
    };
    expect(await page({ ...scope, before })).toMatchObject({
      more: false,
      unread: 2,
      entries: [{ body: "first" }],
    });
  });

  it("pages through a clock rollback in log order and stops on a full final page", async () => {
    const { send } = await team();
    await bind();
    for (const time of [6, 5, 1, 2, 3, 4]) await send(`mail-${time}`, 10000 + time);
    let current = await page({ ...scope, limit: 1 });
    for (const time of [4, 3, 2, 1, 5, 6]) {
      expect(current).toMatchObject({ more: time !== 6, entries: [{ body: `mail-${time}` }] });
      const before = current.entries[0]?.cursor;
      if (!before) throw new Error("Missing boundary");
      current = await page({ ...scope, limit: 1, before });
    }
    expect(current).toMatchObject({ more: false, entries: [] });
  });

  it("seeks both mailbox indexes without sorting on first and older pages", async () => {
    const { send } = await team();
    await bind();
    await send("mail");
    const before = (await page()).entries[0]?.cursor;
    if (!before) throw new Error("Missing cursor");
    for (const request of [scope, { ...scope, before }]) {
      const plans: string[] = [];
      expect((await read(request, [], plans)).ok).toBe(true);
      const range = "before" in request ? " AND sequence<?" : "";
      expect(plans).toContain(`SEARCH i USING INDEX inbox_by_mailbox (mailbox=?${range})`);
      expect(plans).toContain(`SEARCH r USING INDEX inbox_returns_by_mailbox (mailbox=?${range})`);
      expect(plans.join(" ")).not.toContain("TEMP B-TREE");
    }
  });

  it("refuses invalid boundaries before querying mail", async () => {
    const { send } = await team();
    await bind();
    await send("first");
    const cursor = (await page()).entries[0]?.cursor;
    if (!cursor) throw new Error("Missing boundary");
    for (const invalid of [
      { limit: 0 },
      { limit: -1 },
      { limit: 1.5 },
      { before: { ...cursor, sequence: 0 } },
      { before: { ...cursor, sequence: -1 } },
      { before: { ...cursor, sequence: 1.5 } },
    ]) {
      const queries: string[] = [];
      expect(await read({ ...scope, ...invalid }, queries)).toEqual({ ok: false, error: { code: "mailbox_unknown" } });
      expect(queries.join(" ")).not.toMatch(/inbox|message_bodies/i);
    }
  });

  it("puts later returns first after a clock rollback and loads their shared body once", async () => {
    const { lead, spare, report, send } = await team();
    await bind();
    await report("spare", spare);
    const sessions = [lead, spare].map((position) => ({ position, generation: 1 }));
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            topology: "build",
            commandId: "both",
            kind: "direct",
            to: { kind: "selection", sessions },
            body: "shared",
          },
          { person: "test-viewer", headers: { [SESSIONS_HEADER]: SESSIONS_READS } },
        ),
      ),
    );
    const prior = world.host.pageHints.sent.length;
    expect(world.host.pageHints.sent.filter((hint) => hint.kind === "mail")).toEqual([
      { person: viewer.id, kind: "mail" },
    ]);
    await send("incoming", 11000);
    await report("next-lead");
    await report("next-spare", spare);
    await world.core((core, host, context) =>
      core.runDue(host, {
        context,
        passedOver: (passed) => {
          throw passed.error;
        },
      }),
    );
    const queries: string[] = [];
    expect(world.host.pageHints.sent.slice(prior)).toEqual(
      ["mail", "return", "return"].map((kind) => ({ person: viewer.id, kind })),
    );
    const result = await read({ ...scope, limit: 3 }, queries);
    if (!result.ok) throw new Error(result.error.code);
    const returned = { state: "returned", message: sent.message, body: "shared", returnedAt: 10000 };
    expect(result.value).toMatchObject({ more: false, unread: 1, entries: [returned, returned, { body: "incoming" }] });
    expect(
      result.value.entries
        .slice(0, 2)
        .map((entry) => entry.delivery)
        .sort(),
    ).toEqual([...sent.deliveries].sort());
    expect(queries.filter((sql) => sql.includes("FROM message_bodies"))).toHaveLength(2);
    for (const entry of result.value.entries.slice(0, 2)) {
      expect(await select(entry.delivery)).toEqual({ ok: true, value: { admissionTopology: "build", entry } });
    }
  });

  it("caps each page at fifty and only loads displayed bodies", async () => {
    const { send } = await team();
    await bind();
    for (let i = 0; i < 101; i++) {
      if (i === 99 || i === 100) expect((await page({ ...scope, limit: 1 })).unread).toBe(i);
      await send(`mail-${i}`, 10000 + i * 61000);
    }
    const queries: string[] = [];
    const result = await read({ ...scope, limit: 100 }, queries);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.entries).toHaveLength(50);
    expect(result.value.unread).toBe(100);
    expect(queries.find((query) => query.includes("COUNT(*) AS unread"))).toContain("LIMIT 100");
    expect(queries.filter((q) => q === "position stream")).toHaveLength(1);
    expect(queries.filter((q) => q === "topology stream")).toHaveLength(1);
    expect(queries.filter((sql) => sql.includes("FROM message_bodies"))).toHaveLength(50);
    const before = result.value.entries.at(-1)?.cursor;
    if (!before) throw new Error("Missing cursor");
    const middle = await page({ ...scope, before });
    expect(middle).toMatchObject({ unread: 100, more: true });
    const last = middle.entries.at(-1)?.cursor;
    if (!last) throw new Error("Missing middle cursor");
    const older = await page({ ...scope, before: last });
    expect(older).toMatchObject({ unread: 100, more: false, entries: [{ body: "mail-0" }] });
    const selected: string[] = [];
    expect(await select(older.entries[0]?.delivery ?? "", { queries: selected })).toEqual({
      ok: true,
      value: { admissionTopology: "build", entry: older.entries[0] },
    });
    expect(selected.filter((sql) => sql.includes("FROM message_bodies"))).toHaveLength(1);
    expect(selected.join(" ")).not.toMatch(/COUNT\(/i);
  }, 120000);
});

describe("a person's reply outcome", () => {
  async function prepare() {
    const { lead, send } = await team();
    await bind();
    const sent = await send("question");
    return replyRequest.parse({
      topology: "build",
      commandId: "answer",
      source: sent.deliveries[0],
      to: { kind: "session", position: lead, generation: 1 },
      kind: "inform",
      body: "Answer",
    });
  }

  function lookup(input: ReplyRequest, id: string = viewer.id, queries: string[] = []) {
    return world.core((core, host) =>
      core.readReplyOutcome({ storage: observed(host.storage, queries) }, { caller: { kind: "person", id }, input }),
    );
  }

  it("reads only the exact reply and person, even while closed, without writing or waking", async () => {
    const input = await prepare();
    expect(await lookup(input)).toEqual({ kind: "unknown" });
    const answer = sentAnswer.parse(resultOf(await world.post("reply", input, { person: "test-viewer" })));
    if (input.to.kind !== "session") throw new Error("Expected a session target");
    const known = { kind: "sent", ...answer };
    const wakes = world.host.wake.asked.length;
    const notices = world.host.notify.sent.length;
    expect(await lookup(input)).toEqual(known);
    expect(await lookup(input, "owner")).toEqual({ kind: "unknown" });
    expect(await lookup({ ...input, commandId: command("other") })).toEqual({ kind: "unknown" });
    for (const edit of [
      { body: "Answer " },
      { to: { ...input.to, generation: 2 } },
      { reference: "urn:edit" },
      { source: made(deliveryId("other")) },
      { kind: "direct" as const },
      { to: { kind: "person" as const } },
    ]) {
      expect(await lookup({ ...input, ...edit })).toEqual({ kind: "changed" });
    }
    expect(world.host.wake.asked).toHaveLength(wakes);
    expect(world.host.notify.sent).toHaveLength(notices);
    world.host.identity.ownDeployment(owner.person);
    resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
    expect(await lookup(input)).toEqual({ ...known, closedAt: 10000 });
    resultOf(await world.post("open_workspace", { commandId: "open" }, owner));
    expect(await lookup(input)).toEqual(known);
    resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
    await team("prod");
    await bind("other-role", "prod");
    const queries: string[] = [];
    expect(await lookup(input, viewer.id, queries)).toBeUndefined();
    expect(queries.join(" ")).not.toMatch(/command_outcomes|workspace_closed/i);
    await bind("restore");
    expect(await lookup(input)).toEqual(known);
  });

  it("keeps an outcome without a request binding unconfirmed", async () => {
    const input = await prepare();
    resultOf(await world.post("reply", input, { person: "test-viewer" }));
    expect(await lookup(input)).toMatchObject({ kind: "sent" });
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("UPDATE command_outcomes SET request_fingerprint = NULL WHERE command_name = ?", [
          "ReplyMessage",
        ]);
      }),
    );
    expect(await lookup(input)).toEqual({ kind: "unknown" });
  });

  it("distinguishes a recorded refusal from a changed request and a missing answer", async () => {
    const input = { ...(await prepare()), to: { kind: "person" as const } };
    expect(await world.post("reply", input, { person: "test-viewer" })).toMatchObject({
      body: { error: { code: "reply_target_mismatch" } },
    });
    expect(await lookup(input)).toEqual({ kind: "refused", error: { code: "reply_target_mismatch" } });
    expect(await lookup({ ...input, body: "new" })).toEqual({ kind: "changed" });
    expect(await lookup(input, "owner")).toEqual({ kind: "unknown" });
  });
});

it("a browser reply uses the same scope as its outcome and a retry after role restoration", async () => {
  const { lead, send } = await team();
  await bind();
  const sent = await send("question");
  const input = replyRequest.parse({
    topology: "build",
    commandId: "web-answer",
    source: sent.deliveries[0],
    to: { kind: "session", position: lead, generation: 1 },
    kind: "inform",
    body: "Yes",
  });
  const submit = () =>
    world.core((core, host, context) => core.replyFromBrowser(host, { caller: viewer, input, context }));
  const first = await submit();
  expect(first).toMatchObject({ ok: true });
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  expect(await submit()).toMatchObject({ ok: false });
  await bind("restore");
  expect(await submit()).toEqual(first);
  expect(await world.core((core, host) => core.readReplyOutcome(host, { caller: viewer, input }))).toEqual({
    kind: "sent",
    ...made(first),
  });
});

it("reads sender listening status once for repeated copies, only on the visible page and under tree access", async () => {
  const first = await team();
  await bind();
  await first.send("early");
  const other = await team("other");
  await bind("other", "other");
  await other.send("middle");
  await other.send("latest");
  const now = made(instant(10000));
  const queries: string[] = [];
  const plans: string[] = [];
  const result = await read({ ...scope, now, limit: 2 }, queries, plans);
  if (!result.ok) throw new Error("Missing page");
  expect(result.value.entries).toMatchObject([
    { body: "latest", currentSenderListening: false },
    { body: "middle", currentSenderListening: false },
  ]);
  expect(queries.filter((q) => q.includes("FROM last_heard"))).toHaveLength(1);
  expect(queries).toContain(`contacts ${JSON.stringify([other.lead])}`);
  expect(plans).toContainEqual(expect.stringMatching(/SEARCH last_heard USING INDEX .*position_id=/));
  const late = await page({ ...scope, now: made(instant(2000000)) });
  expect(late.entries.map((row) => row.currentSenderListening)).toEqual([false, false, false]);
  resultOf(await world.post("unbind_role", { ...role, topology: "other", commandId: "remove" }, owner));
  const hiddenQueries: string[] = [];
  const hidden = await read({ ...scope, now, topology: made(topologyName("other")) }, hiddenQueries);
  expect(hidden).toMatchObject({ ok: true, value: { entries: [{ body: "latest" }, { body: "middle" }] } });
  expect(hiddenQueries.join(" ")).not.toContain("FROM last_heard");
  const denied = await page({ ...scope, now });
  expect(denied.entries[0]).not.toHaveProperty("currentSenderListening");
  expect(denied.entries[1]).not.toHaveProperty("currentSenderListening");
  expect(denied.entries[2]).toHaveProperty("currentSenderListening", false);
});

it("distinguishes a listening session from a recent send even at the listener deadline", async () => {
  const { lead, send } = await team();
  await bind();
  await send("original");
  const status = async (at: number) =>
    (await page({ ...scope, now: made(instant(at)) })).entries[0]?.currentSenderListening;
  expect(await status(10000)).toBe(false);
  await world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.exec("UPDATE last_heard SET asked_at = ? WHERE position_id = ?", [10000, lead]),
    ),
  );
  const end = 10000 + LISTENER_WINDOW;
  expect(await status(end)).toBe(true);
  await send("still-active", end + 1);
  expect(await status(end + 1)).toBe(false);
  expect((await page()).entries[0]).not.toHaveProperty("currentSenderListening");
});

it("keeps the original sender but reports only the current holder's known listening status", async () => {
  const { send, lead, report } = await team();
  await bind();
  await send("original");
  await report("replacement");
  const current = async () => (await page({ ...scope, now: made(instant(10000)) })).entries[0];
  expect(await current()).toMatchObject({ sender: { position: lead, generation: 1 }, currentSenderListening: false });
  await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.exec("UPDATE last_heard SET generation = 1 WHERE position_id = ?", [lead])),
  );
  expect(await current()).not.toHaveProperty("currentSenderListening");
  await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.exec("DELETE FROM last_heard WHERE position_id = ?", [lead])),
  );
  expect(await current()).not.toHaveProperty("currentSenderListening");
});

it("keeps recorded names and generations while roles follow current access and topology order", async () => {
  const { send, report, lead } = await team();
  await bind();
  const delivery = (await send("original")).deliveries[0];
  if (!delivery) throw new Error("Missing delivery");
  await report("replacement");
  const selected = {
    key: "app/lead",
    sender: { position: lead, generation: 1 },
    currentSenderRole: { name: "lead", index: 0 },
  };
  expect((await page()).entries).toMatchObject([selected]);
  expect(await select(delivery)).toMatchObject({ ok: true, value: { entry: selected } });
  const apply = (commandId: string, name: string) =>
    world.post(
      "apply_topology",
      {
        topology: "build",
        baseVersion: 1,
        commandId,
        document: {
          topology: "build",
          roles: { editor: { grants: [] } },
          teams: { app: { lead: { role: name }, spare: { role: "worker" }, editor: { role: "editor" } } },
        },
      },
      owner,
    );
  expect(await apply("reassign", "editor")).toMatchObject({
    body: { error: { code: "topology_reapply_not_supported" } },
  });
  resultOf(await apply("reorder", "lead"));
  expect((await page()).entries).toMatchObject([{ ...selected, currentSenderRole: { name: "lead", index: 1 } }]);
  await team("other");
  await bind("other", "other");
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  expect((await page()).entries[0]).not.toHaveProperty("currentSenderRole");
  const chosen = await select(delivery);
  if (!chosen.ok) throw new Error("Lost readable selection");
  expect(chosen.value.entry).not.toHaveProperty("currentSenderRole");
  expect(chosen.value.entry).toMatchObject({ key: selected.key, sender: selected.sender });
});

it.each([false, true])("does not colour a drained sender from a reused key (terminate %s)", async (terminate) => {
  const { send, lead } = await team();
  await bind();
  await send("old");
  resultOf(
    await world.post(
      "apply_topology",
      {
        topology: "build",
        baseVersion: 1,
        commandId: "remove",
        ...(terminate ? { terminate: "removed" } : {}),
        document: { topology: "build", teams: { app: { spare: { role: "worker" } } } },
      },
      owner,
    ),
  );
  if (terminate) {
    const next = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          {
            topology: "build",
            baseVersion: 2,
            commandId: "replace",
            document: {
              topology: "build",
              roles: { editor: { grants: [] } },
              teams: { app: { lead: { role: "editor" }, spare: { role: "worker" } } },
            },
          },
          owner,
        ),
      ),
    );
    const replacement = next.positions.find((p) => p.key === "app/lead");
    expect(replacement).toBeDefined();
    expect(replacement?.id).not.toBe(lead);
  }
  const [old] = (await page({ ...scope, now: made(instant(10000)) })).entries;
  expect(old).not.toHaveProperty("currentSenderListening");
  expect(old).toMatchObject({ key: "app/lead", sender: { position: lead, generation: 1 } });
  expect(old).not.toHaveProperty("currentSenderRole");
});

it("emits only after commit and never after rollback, refusal or replay", async () => {
  await team();
  await world.core(async (core, host, context) => {
    const request = {
      handler: core.bindRole,
      context,
      command: {
        commandId: command("new-binding"),
        topology: made(topologyName("build")),
        person: "new",
        role: "admin",
        boundBy: { kind: "person", id: "owner" },
      },
    } as const;
    const rollback = new Error("rollback");
    let abort = true;
    let committed = false;
    const observed: boolean[] = [];
    const storage: Storage = {
      async transaction(work) {
        const result = await host.storage.transaction(async (tx) => {
          const value = await work(tx);
          if (abort) throw rollback;
          return value;
        });
        committed = true;
        return result;
      },
    };
    const pageHints = {
      listening() {
        throw new Error("cannot count listeners");
      },
      changed: async () => {
        observed.push(committed);
      },
    };
    const attempt = () => core.handle({ storage, pageHints }, request);
    await expect(attempt()).rejects.toBe(rollback);
    expect(observed).toEqual([]);
    abort = false;
    expect((await attempt()).ok).toBe(true);
    expect((await attempt()).ok).toBe(true);
    const refused = await core.handle(
      { storage, pageHints },
      {
        ...request,
        command: { ...request.command, commandId: command("refusal"), boundBy: { kind: "person", id: "nobody" } },
      },
    );
    expect(refused.ok).toBe(false);
    expect(observed).toEqual([true]);
  });
});

it("coalesces one choice and spends no extra SQL on either a new or unchanged view", async () => {
  const { send } = await team();
  await bind();
  const first = await send("left");
  const second = await send("right");
  const prior = world.host.pageHints.sent.length;
  await world.core(async (core, host, context) => {
    async function choose(id: string, delivery: string | undefined, live: boolean) {
      const statements: string[] = [];
      let writes = 0;
      const storage: Storage = {
        transaction: (work) =>
          host.storage.transaction(async (tx) => {
            const changes = async () => Number((await tx.query("SELECT total_changes() AS n", []))[0]?.n);
            const before = await changes();
            const result = await work({
              query(sql, params) {
                statements.push(sql);
                return tx.query(sql, params);
              },
              exec(sql, params) {
                statements.push(sql);
                return tx.exec(sql, params);
              },
            });
            writes += (await changes()) - before;
            return result;
          }),
      };
      const topology = made(topologyName("build"));
      const result = await core.chooseDelivery(
        { storage, ...(live ? { pageHints: host.pageHints } : {}) },
        {
          context,
          command: {
            commandId: command(id),
            caller: { kind: "person", person: viewer.id },
            delivery: made(deliveryId(delivery ?? "")),
            topology,
            expectedTopology: topology,
            route: "choose",
          },
        },
      );
      expect(result.ok).toBe(true);
      return { statements, writes };
    }
    for (const turn of ["first", "again"]) {
      const silent = await choose(`left-${turn}`, first.deliveries[0], false);
      const live = await choose(`right-${turn}`, second.deliveries[0], true);
      expect(live.statements.length).toBeGreaterThan(0);
      expect(live).toEqual(silent);
    }
  });
  expect(world.host.pageHints.sent.slice(prior)).toEqual([{ person: viewer.id, kind: "read" }]);
});

it.each([false, true])("skips the role read and hint when closing without listeners (retry %s)", async (retry) => {
  await team();
  await world.core(async (core, host, context) => {
    let transactions = 0;
    let connected = retry;
    const observed: boolean[] = [];
    let calls = 0;
    const storage: Storage = {
      async transaction(work) {
        transactions++;
        if (connected) {
          const rollback = new Error("retry");
          await expect(
            host.storage.transaction(async (tx) => {
              await work(tx);
              throw rollback;
            }),
          ).rejects.toBe(rollback);
          connected = false;
        }
        return host.storage.transaction(work);
      },
    };
    const pageHints = {
      listening() {
        observed.push(connected);
        return connected;
      },
      async changed() {
        calls++;
      },
    };
    const result = await core.handle(
      { storage, pageHints },
      {
        handler: closeWorkspace,
        context,
        command: { commandId: command("close"), closedBy: { kind: "person", id: "owner" } },
      },
    );
    expect(result.ok).toBe(true);
    expect(observed).toEqual(retry ? [true, false] : [false]);
    expect({ transactions, calls }).toEqual({ transactions: 1, calls: 0 });
  });
});
