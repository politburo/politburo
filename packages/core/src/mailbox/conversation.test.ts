import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  issuedRoleInviteAnswer,
  reportedInAnswer,
  sentAnswer,
} from "../http-operations/http-operations.ts";
import { messageOthersProjector } from "../message-others/message-others.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage } from "../storage/storage.ts";
import { parseTeamPath, topologyName } from "../topology-document/topology-names.ts";
import type { ConversationRead } from "./conversation.ts";

let world: HttpWorld;
const owner = { person: "owner-login" };
const viewer = { person: "viewer-login" };
const scope = { caller: { kind: "person", id: "viewer" }, workspace: "one" } as const;
const role = { topology: "build", role: "admin", person: "viewer" };
const denied = { ok: false, error: { code: "mailbox_unknown" } };
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn(owner.person, "owner");
  world.host.identity.signIn(viewer.person, "viewer");
});
afterEach(() => world.dispose());

async function team(topology = "build") {
  const document = { topology, teams: { app: { lead: { role: "lead" }, spare: { role: "worker" } } } };
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post("apply_topology", { commandId: `apply-${topology}`, baseVersion: 0, topology, document }, owner),
    ),
  );
  const lead = applied.positions.find((p) => p.key === "app/lead")?.id;
  const spare = applied.positions.find((p) => p.key === "app/spare")?.id;
  if (!lead || !spare) throw new Error("Missing positions");
  const bind = async (id: string, position = lead) => {
    const { code } = issuedEnrolmentCodeAnswer.parse(
      resultOf(await world.post("issue_enrolment_code", { commandId: `issue-${id}`, position, topology }, owner)),
    );
    return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: `join-${id}`, code })));
  };
  const first = await bind(topology);
  const session = { authorization: `Bearer ${first.token}` };
  resultOf(await world.post("bind_role", { ...role, topology, commandId: `bind-${topology}` }, owner));
  const incoming = async (id: string, now = 10_000) =>
    sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          { commandId: id, topology, to: { kind: "person_role", role: "admin" }, kind: "inform", body: id },
          { ...session, now },
        ),
      ),
    );
  const outgoing = async (id: string, to: object = { kind: "position", position: lead }, now = 10_000) =>
    sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          { commandId: id, topology, to, kind: "inform", body: id, reference: "urn:test" },
          { ...viewer, now, headers: { "politburo-sessions": "reads" } },
        ),
      ),
    );
  return { incoming, outgoing, lead, spare, bind, session };
}

function read(request: ConversationRead = scope, queries: string[] = [], plans?: string[]) {
  // Workspace admission already reads bindings. Count the additional reads for displayed mail.
  let displaying = false;
  return world.core((core, host) =>
    core.readConversation(
      {
        storage: {
          transaction: (work) =>
            host.storage.transaction((tx) =>
              work({
                exec: async () => {
                  throw new Error("Conversation wrote storage");
                },
                query: async (sql, params) => {
                  if (
                    plans &&
                    (sql.includes("FROM inbox i ") ||
                      sql.includes("type='MessageStored'") ||
                      sql.includes("stream_id IN"))
                  ) {
                    for (const row of await tx.query(`EXPLAIN QUERY PLAN ${sql}`, params))
                      plans.push(String(row.detail));
                  }
                  if (sql.includes("FROM message_bodies")) displaying = true;
                  queries.push(
                    params[0] === "position" ||
                      (displaying && (params[0] === "role-bindings" || params[0] === "topology"))
                      ? `${params[0]} stream`
                      : sql,
                  );
                  return tx.query(sql, params);
                },
              }),
            ),
        },
      },
      request,
    ),
  );
}
async function page(request: ConversationRead = scope, queries: string[] = []) {
  const result = await read(request, queries);
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

it("checks current workspace access ahead of every mail read, even after closure", async () => {
  const queries: string[] = [];
  expect(await read(scope, queries)).toEqual(denied);
  const { incoming } = await team();
  await incoming("private");
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  world.host.identity.ownDeployment(owner.person);
  resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
  expect(await read(scope, queries)).toEqual(denied);
  expect(queries.join(" ")).not.toMatch(/workspace_closed|inbox|message_bodies|MessageStored|position stream/);
});

it("shows the viewer’s copy alone and one send with its recorded deliveries across replay", async () => {
  const { incoming, outgoing, lead, spare, bind, session } = await team();
  resultOf(await world.post("bind_role", { ...role, person: "other-admin", commandId: "also" }, owner));
  await incoming("shared");
  await bind("spare", spare);
  const sent = await outgoing("both", {
    kind: "selection",
    sessions: [lead, spare].map((position) => ({ position, generation: 1 })),
  });
  const latest = (await page()).entries.at(-1);
  if (latest?.direction !== "outgoing") throw new Error("Missing send");
  const copy = latest.deliveries.find(({ recipient }) => recipient.kind === "session" && recipient.position === lead);
  if (!copy) throw new Error("Missing lead copy");
  const request = { topology: "build", delivery: copy.delivery };
  resultOf(await world.post("fetch", request, session));
  resultOf(await world.post("ack_receipt", { ...request, commandId: "received" }, session));
  await bind("new");
  await world.core((core, host, context) =>
    core.runDue(host, {
      context,
      passedOver: (mark) => {
        throw mark.error;
      },
    }),
  );
  const before = await world.log();
  const queries: string[] = [];
  const answer = await page(scope, queries);
  expect(answer.entries).toMatchObject([
    {
      direction: "incoming",
      body: "shared",
      key: "app/lead",
      sender: { position: lead, generation: 1 },
      currentSenderRole: { name: "lead", index: 0 },
      otherRecipients: 1,
      state: "created",
    },
    {
      direction: "outgoing",
      message: sent.message,
      body: "both",
      reference: "urn:test",
      deliveries: expect.arrayContaining([
        expect.objectContaining({
          key: "app/lead",
          recipient: { kind: "session", position: lead, generation: 1 },
          state: "returned",
          reason: "session_replaced",
          taken: true,
          returnedGeneration: 1,
        }),
        expect.objectContaining({
          key: "app/spare",
          recipient: { kind: "session", position: spare, generation: 1 },
          state: "created",
        }),
      ]),
    },
  ]);
  expect(JSON.stringify(answer)).not.toContain("other-admin");
  expect(queries.filter((q) => q.includes("FROM message_bodies"))).toHaveLength(2);
  expect(await world.log()).toEqual(before);
  await world.core((core, host, context) =>
    host.storage.transaction((tx) => core.rebuildProjector(tx, { projector: core.inboxProjector, at: context.now })),
  );
  expect(await page()).toEqual(answer);
  expect(await page(selectedTeam("app"))).toEqual(answer);
  expect((await page({ ...scope, position: made(positionId(spare)) })).entries).toMatchObject([{ body: "both" }]);
  expect((await page({ ...scope, caller: { kind: "person", id: "owner" } })).entries).toEqual([]);
});

it("loads each named position once across incoming, direct and team mail", async () => {
  const { incoming, outgoing, lead, bind, spare } = await team();
  await bind("spare", spare);
  await incoming("first");
  await incoming("second");
  await outgoing("direct", { kind: "session", position: lead, generation: 1 });
  await outgoing("many", { kind: "team", team: "app" });
  const queries: string[] = [];
  expect((await page(scope, queries)).entries).toMatchObject([
    { key: "app/lead" },
    { key: "app/lead" },
    { key: "app/lead", deliveries: [{ key: "app/lead" }] },
    {
      to: { kind: "team", team: "app" },
      deliveries: expect.arrayContaining([
        expect.objectContaining({ key: "app/lead" }),
        expect.objectContaining({ key: "app/spare" }),
      ]),
    },
  ]);
  expect(queries.filter((q) => q === "position stream")).toHaveLength(2);
  expect(queries.filter((q) => q === "role-bindings stream")).toHaveLength(1);
  expect(queries.filter((q) => q === "topology stream")).toHaveLength(1);
  const filtered: string[] = [];
  const onlySent = await page({ ...scope, position: made(positionId(spare)) }, filtered);
  expect(onlySent.entries.map((e) => e.body)).toEqual(["many"]);
  expect(onlySent.entries[0]).not.toHaveProperty("currentSenderRole");
  expect(filtered).not.toContain("role-bindings stream");
  expect(filtered).not.toContain("topology stream");
});

it("names the exact session recipients of a group send", async () => {
  const { outgoing } = await team();
  const topology = "build";
  resultOf(
    await world.post(
      "apply_topology",
      {
        topology,
        commandId: "pool",
        baseVersion: 1,
        document: {
          topology,
          teams: { app: { lead: { role: "lead" }, spare: { role: "worker" }, pool: { role: "worker", up_to: 2 } } },
        },
      },
      owner,
    ),
  );
  const group = "app/pool";
  const join = async (id: string) => {
    const { code } = issuedRoleInviteAnswer.parse(
      resultOf(await world.post("issue_role_invite", { topology, commandId: `issue-${id}`, group }, owner)),
    );
    return reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: id, code })));
  };
  const members = [await join("one"), await join("two")];
  await outgoing("group", { kind: "group", group });
  const queries: string[] = [];
  expect((await page(scope, queries)).entries).toMatchObject([
    {
      to: { kind: "group", group },
      deliveries: expect.arrayContaining(
        members.map(({ position, key }) =>
          expect.objectContaining({ key, recipient: { kind: "session", position, generation: 1 } }),
        ),
      ),
    },
  ]);
  expect(queries.filter((q) => q === "position stream")).toHaveLength(2);
  expect((await page(selectedTeam("app"))).entries.map((e) => e.body)).toEqual(["group"]);
});

it("retains the sending topology and position address after retirement and a role change", async () => {
  const { outgoing, spare } = await team();
  await outgoing("sent", { kind: "position", position: spare });
  resultOf(
    await world.post(
      "apply_topology",
      {
        topology: "build",
        commandId: "retire",
        baseVersion: 1,
        document: { topology: "build", teams: { app: { lead: { role: "lead" } } } },
      },
      owner,
    ),
  );
  const reapplied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        {
          topology: "build",
          commandId: "restore",
          baseVersion: 2,
          document: { topology: "build", teams: { app: { lead: { role: "lead" }, spare: { role: "worker" } } } },
        },
        owner,
      ),
    ),
  );
  const replacement = reapplied.positions.find((p) => p.key === "app/spare")?.id;
  if (!replacement) throw new Error("Missing replacement");
  expect(replacement).not.toBe(spare);
  await outgoing("new", { kind: "position", position: replacement });
  expect((await page({ ...scope, position: made(positionId(replacement)) })).entries).toMatchObject([{ body: "new" }]);
  const other = await team("other");
  await other.outgoing("elsewhere");
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  world.host.identity.ownDeployment(owner.person);
  resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
  const request = { ...scope, topology: made(topologyName("build")), position: made(positionId(spare)), limit: 1 };
  const answer = await page(request);
  expect(answer).toMatchObject({
    closedAt: 10000,
    admissionTopology: "other",
    entries: [
      {
        topology: "build",
        body: "sent",
        key: "app/spare",
        deliveries: [
          {
            key: "app/spare",
            state: "returned",
            reason: "no_session",
            taken: false,
            recipient: { kind: "position", position: spare },
          },
        ],
      },
    ],
  });
  await world.core((core, host, context) =>
    host.storage.transaction((tx) => core.rebuildProjector(tx, { projector: core.inboxProjector, at: context.now })),
  );
  expect(await page(request)).toEqual(answer);
  expect((await page(selectedTeam("app"))).entries.map((e) => e.body)).toEqual(["sent", "new"]);
});

it("keeps a buffered match and scopes both Older boundaries at equal times", async () => {
  const { incoming, outgoing, spare } = await team();
  await incoming("first");
  await outgoing("second");
  await incoming("third");
  const { older, entries } = await page({ ...scope, limit: 1 });
  expect(entries.map((e) => e.body)).toEqual(["third"]);
  if (!older) throw new Error("Missing cursor");
  await outgoing("late");
  expect((await page({ ...scope, before: older })).entries.map((e) => e.body)).toEqual(["first", "second"]);
  for (const changed of [
    { workspace: "other" },
    { caller: { kind: "person", id: "owner" } as const },
    { topology: made(topologyName("build")) },
    { position: made(positionId(spare)) },
  ]) {
    expect(await read({ ...scope, ...changed, before: older })).toEqual(denied);
  }
  expect(await read({ ...scope, before: { ...older, incoming: -1 } })).toEqual(denied);
  expect(await read({ ...scope, before: { ...older, outgoing: -1 } })).toEqual(denied);
  expect(await read({ ...scope, limit: 0 })).toEqual(denied);
});

// Seed just the send candidates that the position filter must discard.
// They deliberately have no bodies or delivery rows. Looking up either
// before filtering would fail this read.
async function unrelated(count: number) {
  await world.core((_, host) =>
    host.storage.transaction((tx) =>
      tx.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
   INSERT INTO events (stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at, recorded_at, command_id, payload)
   SELECT 'message','unrelated-'||i,1,type,v,asserted_by,occurred_at+i,recorded_at+i,'other-'||i,payload
   FROM events CROSS JOIN n WHERE sequence=(SELECT MAX(sequence) FROM events WHERE type='MessageStored')`,
        [count],
      ),
    ),
  );
}

it.each([498, 499])(
  "scans up to five sparse batches without losing the older incoming copy (%i extra)",
  async (extra) => {
    const { incoming, outgoing, lead, spare } = await team();
    await incoming("match");
    await outgoing("miss", { kind: "position", position: spare }, 11_000);
    await unrelated(extra);
    const request = { ...scope, position: made(positionId(lead)) };
    const queries: string[] = [];
    const first = await page(request, queries);
    expect(queries.filter((sql) => sql.includes("type='MessageStored'"))).toHaveLength(5);
    if (extra === 499) {
      expect(first.entries).toEqual([]);
      expect(first.searchedThrough).toBe(11_000);
      expect(queries.some((q) => q.includes("message_bodies"))).toBe(false);
      if (!first.older) throw new Error("Missing sparse cursor");
      expect((await page({ ...request, before: first.older })).entries).toMatchObject([{ body: "match" }]);
    } else {
      expect(first.entries).toMatchObject([{ body: "match" }]);
      expect(first.older).toBeUndefined();
    }
  },
);

it("stops at the last incoming miss before a buffered outgoing match", async () => {
  const { incoming, outgoing, spare } = await team();
  await outgoing("match", { kind: "position", position: spare });
  await incoming("miss", 11_000);
  // Repeat the nonmatching delivery and its creation record. The original
  // copy, not the older matching send, ends the fifth batch.
  await world.core((_, host) =>
    host.storage.transaction(async (tx) => {
      await tx.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<499)
      INSERT INTO events (stream_kind,stream_id,stream_version,type,v,asserted_by,occurred_at,recorded_at,command_id,payload)
      SELECT stream_kind,'copy-'||i,1,type,v,asserted_by,occurred_at+i,recorded_at+i,'copy-'||i,payload
      FROM events CROSS JOIN n WHERE sequence=(SELECT MAX(sequence) FROM inbox)`,
        [],
      );
      await tx.exec(
        `INSERT INTO inbox(sequence,delivery_id,mailbox,message_id,recipient,sender,kind,body_bytes,created_at,state,relied,sender_mailbox,sender_generation)
      SELECT e.sequence,e.stream_id,b.mailbox,b.message_id,b.recipient,b.sender,b.kind,b.body_bytes,e.occurred_at,b.state,b.relied,b.sender_mailbox,b.sender_generation
      FROM events e CROSS JOIN inbox b WHERE e.stream_kind='delivery' AND e.stream_id LIKE 'copy-%'
      AND b.sequence=(SELECT MAX(sequence) FROM inbox)`,
        [],
      );
    }),
  );
  const request = { ...scope, position: made(positionId(spare)) };
  const first = await page(request);
  expect(first.entries).toEqual([]);
  expect(first.searchedThrough).toBe(11_000);
  if (!first.older) throw new Error("Missing incoming frontier");
  expect((await page({ ...request, before: first.older })).entries.map((e) => e.body)).toEqual(["match"]);
});

it("limits materialized messages and bodies to 50, even for a larger request", async () => {
  const { incoming } = await team();
  // A position may have at most 50 untaken copies per recipient. A person
  // can receive the next one after acknowledging the first.
  const sent = await incoming("first");
  const request = { topology: "build", delivery: sent.deliveries[0] };
  resultOf(await world.post("fetch", request, viewer));
  resultOf(await world.post("ack_receipt", { ...request, commandId: "received" }, viewer));
  for (let i = 1; i <= 50; i++) await incoming(`entry-${i}`);
  const queries: string[] = [];
  const answer = await page({ ...scope, limit: 51 }, queries);
  expect(answer.entries).toHaveLength(50);
  expect(queries.filter((q) => q === "position stream")).toHaveLength(1);
  expect(queries.filter((q) => q.includes("FROM message_bodies"))).toHaveLength(50);
  if (!answer.older) throw new Error("No next page");
  expect((await page({ ...scope, before: answer.older })).entries).toMatchObject([
    { body: "first", state: "receipt_acked" },
  ]);
});

it("checks permission per recorded topology once, even for a filtered history after access changes", async () => {
  const build = await team();
  await build.incoming("first");
  await build.incoming("second");
  const other = await team("other");
  await other.incoming("third");
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  const queries: string[] = [];
  const history = await page({ ...scope, topology: made(topologyName("build")) }, queries);
  expect(history.entries.map((e) => e.body)).toEqual(["first", "second"]);
  for (const entry of history.entries) expect(entry).not.toHaveProperty("currentSenderRole");
  expect(queries.filter((q) => q === "role-bindings stream")).toHaveLength(1);
  expect(queries).not.toContain("topology stream");
  expect((await page()).entries.map((e) => e.currentSenderRole?.name)).toEqual([undefined, undefined, "lead"]);
});

it("hints one reader per change and commit across mail, handover, receipt, returns and access", async () => {
  const { incoming, outgoing, lead, bind, session } = await team();
  const hints = () => world.host.pageHints.sent;
  expect(hints()).toEqual([
    { person: "owner", kind: "access" },
    { person: "viewer", kind: "access" },
  ]);
  const sent = await incoming("incoming");
  await incoming("incoming");
  expect(hints().slice(2)).toEqual([{ person: "viewer", kind: "mail" }]);
  const request = { topology: "build", delivery: sent.deliveries[0] };
  resultOf(await world.post("fetch", request, viewer));
  resultOf(await world.post("ack_receipt", { ...request, commandId: "read" }, viewer));
  const out = await outgoing("forward", { kind: "session", position: lead, generation: 1 });
  resultOf(await world.post("fetch", { topology: "build", delivery: out.deliveries[0] }, session));
  await bind("again");
  await world.core((core, host, context) =>
    core.runDue(host, {
      context,
      passedOver: (mark) => {
        throw mark.error;
      },
    }),
  );
  expect(hints().slice(3)).toEqual(
    ["read", "read", "mail", "read", "return"].map((kind) => ({ person: "viewer", kind })),
  );
  resultOf(await world.post("unbind_role", { ...role, commandId: "remove" }, owner));
  world.host.identity.ownDeployment(owner.person);
  resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
  expect(hints().slice(-2)).toEqual([
    { person: "viewer", kind: "access" },
    { person: "owner", kind: "access" },
  ]);
});

it("keeps a committed delivery readable after the page host fails", async () => {
  const { incoming } = await team();
  let calls = 0;
  world.host.pageHints.changed = async () => {
    calls++;
    throw new Error("offline");
  };
  await incoming("delivered");
  await incoming("delivered");
  expect(calls).toBe(1);
  expect((await page()).entries).toHaveLength(1);
});

it("rechecks access when a page acts twice on a late hint", async () => {
  const { incoming } = await team();
  const queued = world.host.pageHints.sent.length;
  await incoming("delayed");
  const hint = world.host.pageHints.sent[queued];
  expect(hint).toEqual({ person: "viewer", kind: "mail" });
  if (!hint) throw new Error("Missing notice");
  const refresh = () => read({ ...scope, caller: { kind: "person", id: hint.person } });
  // Ignore the notice. An ordinary read already sees the committed mail.
  expect((await page()).entries).toHaveLength(1);
  resultOf(await world.post("unbind_role", { ...role, commandId: "revoke" }, owner));
  const before = await world.log();
  expect(await refresh()).toEqual(denied);
  expect(await refresh()).toEqual(denied);
  expect(await world.log()).toEqual(before);
});

it("reopens and wakes despite a stalled first page and a throwing second page", async () => {
  await team();
  world.host.identity.ownDeployment(owner.person);
  resultOf(await world.post("close_workspace", { commandId: "close" }, owner));
  const prior = world.host.wake.asked.length;
  const readers: string[] = [];
  let release = () => {};
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  world.host.pageHints.changed = ({ person }) => {
    readers.push(person);
    if (readers.length === 1) return stalled;
    throw new Error("unavailable");
  };
  let completed = false;
  const opening = world.post("open_workspace", { commandId: "open" }, owner).then((answer) => {
    resultOf(answer);
    completed = true;
  });
  try {
    await vi.waitFor(() => expect(readers.length).toBeGreaterThan(0), { timeout: 5000 });
    await vi.waitFor(() => expect(completed).toBe(true));
    expect(readers.sort()).toEqual(["owner", "viewer"]);
    expect(world.host.wake.asked.length).toBeGreaterThan(prior);
  } finally {
    release();
    await opening;
  }
});

it("passes page hints through the narrow report-in host when a new session collects mail", async () => {
  const { outgoing, spare } = await team();
  const { code } = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: "issue-spare", topology: "build", position: spare }, owner),
    ),
  );
  await outgoing("waiting", { kind: "position", position: spare });
  const prior = world.host.pageHints.sent.length;
  await world.core(async (core, host, context) => {
    const result = await core.reportIn(
      { storage: host.storage, secrets: host.secrets, pageHints: host.pageHints },
      { context, command: { commandId: command("spare"), code: new core.Secret(code) }, returns: "given" },
    );
    expect(result.ok).toBe(true);
  });
  expect(world.host.pageHints.sent.slice(prior)).toEqual([{ person: "viewer", kind: "read" }]);
});

it("expires two personal sends despite a rejected first hint and gives neither hint twice", async () => {
  const { lead } = await team();
  for (const id of ["early", "later"]) {
    resultOf(
      await world.post(
        "send",
        {
          commandId: id,
          topology: "build",
          kind: "inform",
          to: { kind: "position", position: lead },
          body: id,
          collectWithin: 900000,
        },
        viewer,
      ),
    );
  }
  const attempts: unknown[] = [];
  world.host.pageHints.changed = async (hint) => {
    attempts.push(hint);
    if (attempts.length === 1) throw new Error("unavailable");
  };
  let connected = false;
  let writing = false;
  const checks: boolean[] = [];
  const alarm = () =>
    world.core(async (core, host, context) => {
      const storage: Storage = {
        async transaction(work) {
          // An alarm has already captured its host when the page catches up.
          if (!connected) {
            connected = true;
            const read = await core.readPersonalInbox(host, scope);
            expect(read.ok && read.value.entries).toEqual([]);
          }
          return host.storage.transaction(async (tx) => {
            writing = true;
            try {
              return await work(tx);
            } finally {
              writing = false;
            }
          });
        },
      };
      const pageHints = {
        listening() {
          checks.push(writing);
          return connected;
        },
        changed: host.pageHints.changed,
      };
      await core.runDue(
        { ...host, storage, pageHints },
        {
          context,
          passedOver: (mark) => {
            throw mark.error;
          },
        },
      );
    }, 920000);
  await alarm();
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.every(Boolean)).toBe(true);
  expect(attempts).toEqual([
    { person: "viewer", kind: "return" },
    { person: "viewer", kind: "return" },
  ]);
  await alarm();
  expect(attempts).toHaveLength(2);
  expect((await world.log()).filter((event) => event.type === "DeliveryReturned")).toHaveLength(2);
});

function selectedTeam(path: string, descendants = false) {
  return { ...scope, topology: made(topologyName("build")), team: { path: made(parseTeamPath(path)), descendants } };
}

async function extendedTeam() {
  const original = await team();
  const document = {
    topology: "build",
    teams: {
      app: { lead: { role: "lead" }, spare: { role: "worker" }, teams: { sub: { helper: { role: "worker" } } } },
      apple: { outsider: { role: "worker" } },
    },
  };
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post("apply_topology", { topology: "build", commandId: "extend", baseVersion: 1, document }, owner),
    ),
  );
  const child = applied.positions.find((p) => p.key === "app/sub/helper")?.id;
  const other = applied.positions.find((p) => p.key === "apple/outsider")?.id;
  if (!child || !other) throw new Error("Missing teams");
  return { ...original, child, other };
}

it("keeps a mixed-team send once with both outcomes in each exact team", async () => {
  const { lead, other, bind, outgoing } = await extendedTeam();
  await bind("outsider", other);
  const sessions = [lead, other].map((position) => ({ position, generation: 1 }));
  const sent = await outgoing("both-teams", { kind: "selection", sessions });
  for (const path of ["app", "apple"]) {
    const { entries } = await page(selectedTeam(path));
    expect(entries).toMatchObject([{ direction: "outgoing", message: sent.message, body: "both-teams" }]);
    const entry = entries[0];
    if (entry?.direction !== "outgoing") throw new Error("Missing send");
    expect(entry.deliveries).toHaveLength(2);
    for (const session of sessions)
      expect(entry.deliveries).toContainEqual(
        expect.objectContaining({
          recipient: { kind: "session", ...session },
          state: "created",
        }),
      );
  }
});

it("scopes both directions to a team, its children or the original position across replacement", async () => {
  const { incoming, outgoing, lead, bind, child, other } = await extendedTeam();
  await incoming("one");
  await outgoing("child", { kind: "position", position: child });
  await outgoing("prefix", { kind: "position", position: other });
  await bind("again");
  await outgoing("two", { kind: "session", position: lead, generation: 2 });
  const exact = selectedTeam("app");
  const subtree = selectedTeam("app", true);
  const entries = (await page(exact)).entries;
  expect(entries).toMatchObject([
    { body: "one", sender: { position: lead, generation: 1 } },
    { body: "two", to: { position: lead, generation: 2 } },
  ]);
  expect((await page({ ...scope, position: made(positionId(lead)) })).entries).toEqual(entries);
  expect((await page(subtree)).entries.map((e) => e.body)).toEqual(["one", "child", "two"]);
  expect((await page(selectedTeam("app/sub"))).entries.map((e) => e.body)).toEqual(["child"]);
  const { older } = await page({ ...subtree, limit: 1 });
  if (!older) throw new Error("Missing team cursor");
  for (const changed of [scope, exact, selectedTeam("apple", true)])
    expect(await read({ ...changed, before: older })).toEqual(denied);
  expect(await read({ ...scope, team: exact.team })).toEqual(denied);
  expect(await read({ ...exact, position: made(positionId(lead)) })).toEqual(denied);
});

it("preserves both older boundaries through an empty page of nonmatching team sends", async () => {
  const { incoming, outgoing } = await team();
  await incoming("first");
  await outgoing("second");
  await incoming("third");
  const document = {
    topology: "build",
    teams: { app: { lead: { role: "lead" }, spare: { role: "worker" } }, other: { peer: { role: "worker" } } },
  };
  const added = appliedTopologyAnswer.parse(
    resultOf(
      await world.post("apply_topology", { topology: "build", baseVersion: 1, commandId: "expand", document }, owner),
    ),
  );
  const position = added.positions.find((p) => p.key === "other/peer")?.id;
  if (!position) throw new Error("Missing peer");
  await outgoing("other", { kind: "position", position }, 12_000);
  await unrelated(499);
  const request = selectedTeam("app");
  const queries: string[] = [];
  const first = await page(request, queries);
  expect(first.entries).toEqual([]);
  expect(first.searchedThrough).toBe(12_000);
  expect(queries.filter((q) => q.includes("type='MessageStored'"))).toHaveLength(5);
  expect(queries.some((q) => q.includes("message_bodies"))).toBe(false);
  if (!first.older) throw new Error("Missing sparse cursor");
  let before = first.older;
  for (const body of ["third", "second", "first"]) {
    const older = await page({ ...request, limit: 1, before });
    expect(older.entries.map((e) => e.body)).toEqual([body]);
    if (body === "first") expect(older.older).toBeUndefined();
    else if (older.older) before = older.older;
    else throw new Error("Lost a complementary boundary");
  }
});

it("seeks both personal sides and the creation event, excluding inspected and other people's mail", async () => {
  const { incoming, outgoing, session, spare } = await team();
  await incoming("received");
  await outgoing("mine");
  const to = { kind: "position", position: spare };
  for (const [id, caller] of [
    ["owned", owner],
    ["between", session],
  ] as const) {
    resultOf(await world.post("send", { commandId: id, topology: "build", to, kind: "inform", body: id }, caller));
  }
  const plans: string[] = [];
  const result = await read(selectedTeam("app"), [], plans);
  expect(result.ok && result.value.entries.map((e) => e.body)).toEqual(["received", "mine"]);
  expect(plans).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/SEARCH i USING INDEX inbox_by_mailbox/),
      expect.stringMatching(/SEARCH events USING INDEX person_sent/),
      expect.stringMatching(/SEARCH events USING INDEX .*stream_kind=.*stream_id=.*stream_version=/),
    ]),
  );
  expect(plans.join(" ")).not.toMatch(/SCAN (events|i)\b|TEMP B-TREE/);
});

it("rolls the personal send index and copies back together, then shows one committed retry", async () => {
  const { lead } = await team();
  const failed = new Error("before commit");
  const send = (abort: boolean) =>
    world.core((core, host, context) => {
      const storage: Storage = {
        transaction: (work) =>
          host.storage.transaction(async (tx) => {
            const answer = await work(tx);
            if (abort) {
              expect(await tx.query("SELECT sequence FROM events WHERE type='MessageStored'", [])).toHaveLength(1);
              expect(await tx.query("SELECT sequence FROM inbox", [])).toHaveLength(1);
              throw failed;
            }
            return answer;
          }),
      };
      return core.sendMessage(
        { ...host, storage },
        {
          context,
          command: {
            commandId: command("retry"),
            topology: made(topologyName("build")),
            sender: { kind: "person", person: "viewer" },
            to: { kind: "position", position: made(positionId(lead)) },
            kind: "inform",
            body: "once",
            readsSessions: true,
          },
        },
      );
    });
  const before = await world.log();
  await expect(send(true)).rejects.toBe(failed);
  expect(await world.log()).toEqual(before);
  expect((await page(selectedTeam("app"))).entries).toEqual([]);
  expect((await send(false)).ok).toBe(true);
  expect((await send(false)).ok).toBe(true);
  expect((await page(selectedTeam("app"))).entries.map((e) => e.body)).toEqual(["once"]);
});

it("reads a released position and personal copy after rebuilding both projections", async () => {
  await team();
  resultOf(await world.post("bind_role", { ...role, person: "recipient", commandId: "recipient" }, owner));
  await world.core((core, host, context) =>
    host.storage.transaction(async (tx) => {
      for (const event of [
        readEventFixture("PositionCreated", 1),
        readEventFixture("MessageStored", 3),
        readEventFixture("DeliveryCreated", 3),
      ]) {
        const appended = await core.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: 0,
          recordedAt: event.recordedAt,
          events: [event],
        });
        if (!appended.ok) throw new Error(appended.error.code);
      }
      await tx.exec("INSERT INTO message_bodies (message_id, body, recorded_at) VALUES (?, ?, ?)", [
        "message-3",
        new TextEncoder().encode("fixture body"),
        context.now,
      ]);
      await core.rebuildProjector(tx, { projector: core.inboxProjector, at: context.now });
      await core.rebuildProjector(tx, { projector: messageOthersProjector, at: context.now });
    }),
  );
  const caller = { kind: "person", id: "recipient" } as const;
  expect((await page({ ...selectedTeam("payments"), caller })).entries).toEqual([]);
  expect((await page({ ...selectedTeam("payments", true), caller })).entries).toMatchObject([
    {
      message: "message-3",
      body: "fixture body",
      key: "payments/api/reviewer",
      sender: { position: "position-1", generation: 1 },
      direction: "incoming",
    },
  ]);
  expect((await page(selectedTeam("payments", true))).entries).toEqual([]);
});
