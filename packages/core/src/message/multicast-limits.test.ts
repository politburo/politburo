import { afterEach, beforeEach, expect, it } from "vitest";
import { eventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import {
  BUILD,
  bound,
  created,
  type MessageWorld,
  messageWorld,
  sendingAt,
  teamApplied,
} from "../../test-support/message/message-world.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import { messageId } from "../message-id/message-id.ts";
import { positionId } from "../position-id/position-id.ts";
import type { Storage } from "../storage/storage.ts";
import { normaliseTopology, storedTeamPath } from "../topology-document/topology-document.ts";
import type { SendMessage } from "./message.ts";

let world: MessageWorld;
beforeEach(() => {
  world = messageWorld();
});
afterEach(() => world.dispose());

const team = { kind: "team", team: storedTeamPath.parse("payments") } as const;
const lead = made(positionId("lead"));
const sender = { kind: "position", position: lead, generation: 1 } as const;
const owner = { kind: "person", person: "ada" } as const;
const worker = (n: number) => made(positionId(`worker-${String(n)}`));
const selection = (count: number) =>
  ({
    kind: "selection",
    sessions: Array.from({ length: count }, (_, i) => ({ position: worker(i + 1), generation: 1 })),
  }) as const;

async function staffed(count: number, limits: object = {}) {
  const document = made(
    normaliseTopology({
      topology: BUILD,
      teams: { payments: { lead: { role: "lead" }, worker: { role: "worker", count }, limits } },
    }),
  );
  const positions = document.positions.map(({ key }) => ({ key, id: made(positionId(key.slice("payments/".length))) }));
  const applied = teamApplied();
  await world.given(
    {
      ...applied,
      payload: {
        ...applied.payload,
        document,
        positions,
        added: positions.map(({ key }) => key),
        grants: grantSet(document),
      },
    },
    firstOwnerBound("ada"),
    ...positions.flatMap(({ id, key }) => {
      const original = created(id, id === lead ? "lead" : "worker");
      return [{ ...original, payload: { ...original.payload, key } }, bound(id, 1)];
    }),
  );
}

function send(id: string, to: SendMessage["to"], from: SendMessage["sender"] = sender) {
  return world.send(
    { commandId: command(id), sender: from, topology: BUILD, kind: "direct", body: "Ready", readsSessions: true, to },
    sendingAt(5000, id),
  );
}

it("charges 28 plus two deliveries and consumes no room for the refused three", async () => {
  await staffed(30);
  expect(made(await send("first", selection(28))).deliveries).toHaveLength(28);
  const refused = { ok: false, error: { code: "send_limit_reached", limit: "sender_per_minute", bound: 30 } };
  expect(await send("over", selection(3))).toMatchObject(refused);
  expect(made(await send("fits", selection(2))).deliveries).toHaveLength(2);
  expect(await send("full", selection(1))).toMatchObject(refused);
  expect(await world.query("SELECT SUM(messages) AS n FROM send_counts")).toEqual([{ n: 30 }]);
  expect(await world.query("SELECT COUNT(*) AS n FROM send_not_taken")).toEqual([{ n: 30 }]);
  expect(await world.query("SELECT COUNT(*) AS n FROM message_bodies")).toEqual([{ n: 2 }]);
});

it("takes exactly 30 from a team, including for a person whose sends consume no allowance", async () => {
  await staffed(30);
  expect(made(await send("owner", selection(30), owner)).deliveries).toHaveLength(30);
  expect(made(await send("lead", team)).deliveries).toHaveLength(30);
  expect(await world.query("SELECT SUM(messages) AS n FROM send_counts")).toEqual([{ n: 30 }]);
});

it("never splits an oversized team or selection", async () => {
  await staffed(31);
  for (const from of [sender, owner]) {
    expect(await send(from.kind, team, from)).toEqual({
      ok: false,
      error: { code: "message_too_many_recipients", selected: from === sender ? 31 : 32, maximum: 30 },
    });
  }
  expect(await send("list", selection(31))).toEqual({ ok: false, error: { code: "message_selection_invalid" } });
  expect(made(await send("fits", selection(30))).deliveries).toHaveLength(30);
});

it.each(["sender_per_hour", "sender_per_day"])(
  "refuses a set that cannot fit the %s without a retry time",
  async (limit) => {
    await staffed(3, { [limit]: 2 });
    expect(await send("large", team)).toEqual({
      ok: false,
      error: { code: "message_too_many_recipients", selected: 3, maximum: 2 },
    });
    expect(made(await send("fits", selection(2))).deliveries).toHaveLength(2);
  },
);

it.each(["team", "selection"])("reopens a v4 %s writer fixture with its original sessions", async (kind) => {
  await staffed(2);
  const { message } = made(await send("fixture", kind === "team" ? team : selection(2)));
  const written = (await world.log()).find((event) => event.type === "MessageStored" && event.stream.id === message);
  if (written?.v !== 4) throw new Error("Missing v4 multicast");
  const fixture = eventFixture(written, `${kind}-writer`);
  expect(fixture).toEqual(written);
  const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = fixture;
  const fresh = messageWorld();
  try {
    await fresh.record([event], recordedAt);
    expect(await fresh.log()).toEqual([{ ...fixture, sequence: 1 }]);
    expect((await fresh.loadMessage(made(messageId(fixture.stream.id)))).model.state).toEqual({
      status: "stored",
      ...fixture.payload,
    });
  } finally {
    fresh.dispose();
  }
});

it("reads team positions only on a fresh send by an admitted sender", async () => {
  await staffed(2);
  async function attempt(person: string) {
    const reads: string[] = [];
    const result = await world.unopened((core, host) => {
      const storage: Storage = {
        transaction: (work) =>
          host.storage.transaction((tx) =>
            work({
              exec: (sql, params) => tx.exec(sql, params),
              query(sql, params) {
                if (
                  sql.includes("FROM events WHERE stream_kind") &&
                  params[0] === "position" &&
                  typeof params[1] === "string"
                )
                  reads.push(params[1]);
                return tx.query(sql, params);
              },
            }),
          ),
      };
      return core.sendMessage(
        { ...host, storage },
        {
          command: {
            commandId: command(person),
            topology: BUILD,
            sender: { kind: "person", person },
            to: team,
            kind: "inform",
            body: "Ready",
            readsSessions: true,
          },
          context: sendingAt(5000, "team"),
        },
      );
    });
    return { result, reads };
  }
  const denied = await attempt("outsider");
  expect(denied.result).toMatchObject({ ok: false, error: { code: "send_not_authorised" } });
  expect(denied.reads).toEqual([]);
  const fresh = await attempt(owner.person);
  expect(made(fresh.result).deliveries).toHaveLength(3);
  expect([...new Set(fresh.reads)].sort()).toEqual([lead, worker(1), worker(2)]);
  expect(await attempt(owner.person)).toEqual({ result: fresh.result, reads: [] });
});
