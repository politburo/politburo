import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { made } from "../../test-support/topology/topology-world.ts";
import { commandId } from "../event/event.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";
import type { Addressee } from "../message-party/message-party.ts";
import { positionId } from "../position-id/position-id.ts";
import { SEND_LIMITS } from "../send-limit/send-limit.ts";
import type { StorageTransaction } from "../storage/storage.ts";
import type { SendLimitTelling, ToldRefusal } from "../tell-people/tell-people.ts";
import { instant } from "../time/time.ts";
import { parsePositionKey, topologyName } from "../topology-document/topology-names.ts";
import {
  keepLimitReached,
  LIMIT_LINE_NAMED,
  LIMIT_TELL_GATHER,
  limitTellingText,
  tellLimitsReached,
} from "./send-limit-told.ts";

// Given a session whose sends reach a limit on sending, when a send is
// refused, then the first refusal in a day for what the limit counts marks a
// person to be told, the alarm's run tells the host once for the sender, and a
// refusal under a day later, or a retry of a stored one, tells no one
// (#381, step 2).

const ADA = { person: "ada-credential" } as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Past the epoch's first day, so the day's window at the first sends begins after the epoch. */
const START = 2 * DAY;
const TOPOLOGY = made(topologyName("build"));
const TEAMS = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };

type Session = { readonly position: string; readonly key: string };

let world: HttpWorld;
let lead: Session;
let worker: Session;
let ids = 0;
beforeEach(async () => {
  world = httpWorld();
  ids = 0;
  world.host.identity.signIn("ada-credential", "ada");
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", teams: TEAMS } },
        { ...ADA, now: START },
      ),
    ),
  );
  const staffed: Session[] = [];
  for (const key of ["payments/lead", "payments/worker"]) {
    const found = applied.positions.find((each) => each.key === key);
    if (found === undefined) throw new Error(`The apply made no position ${key}`);
    const name = key.replace("/", "-");
    const issued = issuedEnrolmentCodeAnswer.parse(
      resultOf(
        await world.post(
          "issue_enrolment_code",
          { commandId: `issue-${name}`, topology: "build", position: found.id },
          { ...ADA, now: START },
        ),
      ),
    );
    reportedInAnswer.parse(
      resultOf(await world.post("report_in", { commandId: `report-${name}`, code: issued.code }, { now: START })),
    );
    staffed.push({ position: found.id, key });
  }
  const [first, second] = staffed;
  if (first === undefined || second === undefined) throw new Error("The team was not staffed");
  lead = first;
  worker = second;
});
afterEach(() => world.dispose());

const TO_OWNERS: Addressee = { kind: "person_role", role: "owner" };

function toPosition(session: Session): Addressee {
  return { kind: "position", position: made(positionId(session.position)) };
}

/** Sends from `from` at each of `times`, in one call of the core, each under a new command id unless one is given. */
function send(
  from: Session,
  to: Addressee,
  times: readonly number[],
  command?: string,
): Promise<readonly { readonly ok: boolean; readonly limit?: string }[]> {
  return world.core(async (core, host) => {
    const results: { readonly ok: boolean; readonly limit?: string }[] = [];
    for (const at of times) {
      ids += 1;
      const result = await core.sendMessage(host, {
        command: {
          commandId: made(commandId(command ?? `send-${ids}`)),
          topology: TOPOLOGY,
          sender: { kind: "position", position: made(positionId(from.position)), generation: 1 },
          to,
          kind: "inform",
          body: "the next turn",
        },
        context: {
          now: made(instant(at)),
          newId: () => {
            ids += 1;
            return `x-${ids}`;
          },
        },
      });
      results.push(
        result.ok || result.error.code !== "send_limit_reached"
          ? { ok: result.ok }
          : { ok: false, limit: result.error.limit },
      );
    }
    return results;
  });
}

/** The 50 sends to the lead that leave its mail not taken at the bound, a minute apart from {@link START}. */
function fiftyToTheLead(): Promise<unknown> {
  return send(
    worker,
    toPosition(lead),
    Array.from({ length: 50 }, (_, index) => START + index * MINUTE),
  );
}

function unexpected(mark: { readonly error: unknown }): never {
  throw new Error("A mark was passed over", { cause: mark.error });
}

/** The alarm's call at `at`, as the host makes it. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core(
    (core, host, context) =>
      core.runDue(host, {
        context,
        passedOver: unexpected,
      }),
    at,
  );
}

/** The send-limit tellings taken; a lapse of the lead's asks, which these sends also make, is not counted. */
function limitTellings(): readonly SendLimitTelling[] {
  return world.host.tellPeople.told.flatMap((telling) => (telling.kind === "send_limit" ? [telling] : []));
}

async function limitTellMark(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT stream_id, due_at FROM due WHERE kind = 'limit_tell' ORDER BY stream_id", []),
    ),
  );
}

async function keptRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query(
        "SELECT sender, addressee_kind, addressee, refused_at, limit_name, bound, told FROM send_limit_told ORDER BY addressee_kind, addressee, sender",
        [],
      ),
    ),
  );
}

const REFUSED = START + 60 * MINUTE;
/** When a refusal at `at` is told: its mark waits {@link LIMIT_TELL_GATHER} for others to gather. */
const toldAt = (at: number): number => at + LIMIT_TELL_GATHER;

describe("a session refused at a limit for the first time in a day", () => {
  it("keeps the refusal, marks its telling due a gathering later and asks wake for it", async () => {
    await fiftyToTheLead();
    const asked = world.host.wake.asked.length;

    const [refused] = await send(worker, toPosition(lead), [REFUSED]);

    expect(refused).toEqual({ ok: false, limit: "mail_not_taken" });
    expect(await keptRows()).toEqual([
      {
        sender: worker.position,
        addressee_kind: "position",
        addressee: lead.position,
        refused_at: REFUSED,
        limit_name: "mail_not_taken",
        bound: 50,
        told: 0,
      },
    ]);
    expect(await limitTellMark()).toEqual([{ stream_id: worker.position, due_at: toldAt(REFUSED) }]);
    expect(world.host.wake.asked.slice(asked)).toContain(toldAt(REFUSED));
  });

  it("is told to the host once, by the sender's key and whom it wrote to, and the mark goes", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED, REFUSED + MINUTE]);

    await alarm(REFUSED + MINUTE);

    expect(limitTellings()).toEqual([
      {
        kind: "send_limit",
        topology: "build",
        sender: { position: worker.position, key: "payments/worker" },
        refusals: [
          {
            limit: "mail_not_taken",
            bound: 50,
            to: { kind: "position", position: lead.position, key: "payments/lead" },
            refusedAt: REFUSED,
          },
        ],
        text: "In build, payments/worker reached a limit on sending, and a send past it was refused: 50 of its messages to payments/lead not yet taken.",
      },
    ]);
    expect(await limitTellMark()).toEqual([]);
    expect(await keptRows()).toMatchObject([{ told: 1 }]);
  });

  it("to the owners is kept apart from a position, and both go in one telling", async () => {
    await fiftyToTheLead();
    await send(
      worker,
      TO_OWNERS,
      Array.from({ length: SEND_LIMITS.pairPerHour }, (_, index) => START + index * 1_000),
    );
    const [toLead, toOwners] = [
      ...(await send(worker, toPosition(lead), [REFUSED])),
      ...(await send(worker, TO_OWNERS, [REFUSED + 1])),
    ];

    await alarm(REFUSED + MINUTE);

    expect([toLead, toOwners]).toEqual([
      { ok: false, limit: "mail_not_taken" },
      { ok: false, limit: "pair_per_hour" },
    ]);
    expect(limitTellings()).toHaveLength(1);
    expect(limitTellings()[0]?.refusals.map((each) => each.to)).toEqual([
      { kind: "position", position: lead.position, key: "payments/lead" },
      { kind: "person_role", role: "owner" },
    ]);
    expect(limitTellings()[0]?.text).toContain(`${SEND_LIMITS.pairPerHour} messages to the owners in an hour`);
  });
});

describe("a refusal at a limit of the sender's own", () => {
  it("is kept by the sender alone, apart from its pairs, and named as to positions", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        const sender = made(positionId(worker.position));
        const now = made(instant(REFUSED + 1));
        await keepLimitReached(tx, {
          sender,
          now,
          refusal: {
            code: "send_limit_reached",
            limit: "sender_per_hour",
            bound: SEND_LIMITS.senderPerHour,
            nextAt: now,
          },
        });
        await keepLimitReached(tx, {
          sender,
          now,
          refusal: {
            code: "send_limit_reached",
            limit: "sender_per_day",
            bound: SEND_LIMITS.senderPerDay,
            nextAt: now,
          },
        });
      }),
    );

    await alarm(REFUSED + MINUTE);

    expect(await keptRows()).toMatchObject([
      { addressee_kind: "position", addressee: lead.position, limit_name: "mail_not_taken" },
      {
        addressee_kind: "positions",
        addressee: "",
        limit_name: "sender_per_hour",
        bound: SEND_LIMITS.senderPerHour,
        told: 1,
      },
    ]);
    expect(limitTellings()[0]?.refusals.map((each) => [each.limit, each.to])).toEqual([
      ["mail_not_taken", { kind: "position", position: lead.position, key: "payments/lead" }],
      ["sender_per_hour", { kind: "positions" }],
    ]);
  });
});

describe("a later refusal for what one limit counts", () => {
  it("under a day after the last writes nothing and tells no one", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await alarm(toldAt(REFUSED));
    const before = await keptRows();

    await send(worker, toPosition(lead), [REFUSED + DAY - 1]);
    await alarm(toldAt(REFUSED + DAY - 1));

    expect(await keptRows()).toEqual(before);
    expect(await limitTellMark()).toEqual([]);
    expect(limitTellings()).toHaveLength(1);
  });

  it("a day after the last is kept anew and told again", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await alarm(toldAt(REFUSED));

    await send(worker, toPosition(lead), [REFUSED + DAY]);
    const mark = await limitTellMark();
    await alarm(toldAt(REFUSED + DAY));

    expect(mark).toEqual([{ stream_id: worker.position, due_at: toldAt(REFUSED + DAY) }]);
    expect(limitTellings().map((telling) => telling.refusals.map((each) => each.refusedAt))).toEqual([
      [REFUSED],
      [REFUSED + DAY],
    ]);
  });

  it("not yet told when the next comes a day on is kept anew, and told once", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    world.host.tellPeople.failNext();
    await expect(alarm(toldAt(REFUSED))).rejects.toThrow();

    await send(worker, toPosition(lead), [REFUSED + DAY]);
    await alarm(toldAt(REFUSED + DAY));

    expect(limitTellings().map((telling) => telling.refusals.map((each) => each.refusedAt))).toEqual([[REFUSED + DAY]]);
  });
});

describe("a retry of a stored refusal", () => {
  it("a day later writes no mark and tells no one", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED], "retried");
    await alarm(toldAt(REFUSED));
    const before = await keptRows();

    const [retried] = await send(worker, toPosition(lead), [REFUSED + DAY], "retried");
    await alarm(toldAt(REFUSED + DAY));

    expect(retried).toEqual({ ok: false, limit: "mail_not_taken" });
    expect(await keptRows()).toEqual(before);
    expect(await limitTellMark()).toEqual([]);
    expect(limitTellings()).toHaveLength(1);
  });
});

describe("a refusal that is not at a limit", () => {
  it("writes nothing and tells no one", async () => {
    const asked = world.host.wake.asked.length;

    const [refused] = await send(worker, { kind: "position", position: made(positionId("nobody")) }, [REFUSED]);

    expect(refused).toEqual({ ok: false });
    expect(await keptRows()).toEqual([]);
    expect(await limitTellMark()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([]);
  });
});

describe("a second sender at the same pair", () => {
  it("is kept and told on its own, though the pair has been told today", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await alarm(toldAt(REFUSED));
    await send(
      lead,
      toPosition(worker),
      Array.from({ length: 50 }, (_, index) => REFUSED + (index + 1) * MINUTE),
    );

    const [back] = await send(lead, toPosition(worker), [REFUSED + 51 * MINUTE]);
    await alarm(REFUSED + 52 * MINUTE);

    expect(back).toEqual({ ok: false, limit: "mail_not_taken" });
    expect(limitTellings().map((telling) => [telling.sender.key, telling.refusals.map((each) => each.to)])).toEqual([
      ["payments/worker", [{ kind: "position", position: lead.position, key: "payments/lead" }]],
      ["payments/lead", [{ kind: "position", position: worker.position, key: "payments/worker" }]],
    ]);
  });
});

describe("what a kept refusal holds", () => {
  it("is no message's body, no credential and no person", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    const values = (await keptRows()).flatMap((row) =>
      typeof row === "object" && row !== null ? Object.values(row).map(String) : [],
    );

    // The same search finds what is kept, so it would find what must not be.
    expect(values.some((value) => value.includes(worker.position))).toBe(true);
    for (const secret of ["the next turn", "ada-credential"])
      expect(values.filter((value) => value.includes(secret))).toEqual([]);
    expect(values).not.toContain("ada");
  });
});

describe("a limit_tell mark whose work throws", () => {
  it("is passed over and stays for the alarm, and the run tells the next sender", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec(
          `INSERT INTO send_limit_told (sender, addressee_kind, addressee, refused_at, limit_name, bound, told)
VALUES ('gone', 'positions', '', ?, 'sender_per_hour', 300, 0)`,
          [REFUSED],
        );
        await tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('limit_tell', 'gone', ?)", [REFUSED]);
      }),
    );
    const passed: { readonly kind: string; readonly position: string | undefined }[] = [];

    world.host.wake.fire(made(instant(toldAt(REFUSED))));
    await world.core(
      (core, host, context) =>
        core.runDue(host, {
          context,
          passedOver: (mark) => passed.push({ kind: mark.kind, position: mark.position }),
        }),
      toldAt(REFUSED),
    );

    expect(passed).toEqual([{ kind: "limit_tell", position: "gone" }]);
    expect(await limitTellMark()).toEqual([{ stream_id: "gone", due_at: toldAt(REFUSED) + MINUTE }]);
    expect(limitTellings().map((telling) => telling.sender.key)).toEqual(["payments/worker"]);
  });
});

describe("a telling the host refuses", () => {
  it("moves the mark a retry on and keeps the refusal untold, and the next run tells it", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    world.host.tellPeople.failNext();

    await expect(alarm(toldAt(REFUSED))).rejects.toThrow("A mark was passed over");
    const moved = await limitTellMark();
    const untold = await keptRows();
    await alarm(toldAt(REFUSED) + MINUTE);

    expect(moved).toEqual([{ stream_id: worker.position, due_at: toldAt(REFUSED) + MINUTE }]);
    expect(untold).toMatchObject([{ told: 0 }]);
    expect(limitTellings()).toHaveLength(1);
    expect(await limitTellMark()).toEqual([]);
  });
});

describe("a channel that is down", () => {
  it("is called once in a run, though two senders have a telling due, and the next run tries the other first, leaving a mark not yet due", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await world.core((_core, host) =>
      host.storage.transaction((tx) => {
        const now = made(instant(REFUSED));
        return keepLimitReached(tx, {
          sender: made(positionId(lead.position)),
          now,
          refusal: {
            code: "send_limit_reached",
            limit: "sender_per_hour",
            bound: SEND_LIMITS.senderPerHour,
            nextAt: now,
          },
        });
      }),
    );
    const tried: string[] = [];
    const passed: string[] = [];
    const run = (at: number) => {
      world.host.wake.fire(made(instant(at)));
      return world.core(
        (core, host, context) =>
          core.runDue(
            {
              ...host,
              tellPeople: {
                tell: async (telling) => {
                  if (telling.kind !== "send_limit") throw new Error(`A telling of kind ${telling.kind} was made`);
                  tried.push(telling.sender.position);
                  throw new Error("the channel is down");
                },
              },
            },
            { context, passedOver: (mark) => passed.push(mark.kind) },
          ),
        at,
      );
    };
    const [first, second] = [lead.position, worker.position].sort();
    const at = toldAt(REFUSED);
    // A third sender still in its gathering minute, whose mark the refusal must leave where it is.
    const later = "later";
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('limit_tell', ?, ?)", [later, at + 2 * MINUTE]),
      ),
    );

    await run(at);

    expect(tried).toEqual([first]);
    expect(passed).toEqual(["limit_tell"]);
    expect(await limitTellMark()).toEqual([
      { stream_id: first, due_at: at + MINUTE },
      { stream_id: second, due_at: at + MINUTE - 1 },
      { stream_id: later, due_at: at + 2 * MINUTE },
    ]);

    await run(at + MINUTE - 1);

    expect(tried).toEqual([first, second]);
  });
});

describe("a refusal whose recipient does not read", () => {
  it("is passed over once a run and left untold, and the rest are told, the marks kept for it", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec(
          `INSERT INTO send_limit_told (sender, addressee_kind, addressee, refused_at, limit_name, bound, told)
VALUES (?, 'position', 'gone', ?, 'pair_per_hour', 120, 0), (?, 'position', 'gone', ?, 'pair_per_hour', 120, 0)`,
          [worker.position, REFUSED, lead.position, REFUSED],
        ),
      ),
    );
    // A second sender refused at the same recipient, whose telling meets it too.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO due (kind, stream_id, due_at) VALUES ('limit_tell', ?, ?)", [
          lead.position,
          toldAt(REFUSED),
        ]),
      ),
    );
    // A stream that holds only an event no server knows, as after a rollback, fails to load.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec(
          `INSERT INTO events (sequence, stream_kind, stream_id, stream_version, type, v, asserted_by, occurred_at,
             recorded_at, command_id, payload)
           SELECT MAX(sequence) + 1, 'position', 'gone', 1, 'NotAnEvent', 1, '{"kind":"control_plane"}', 0, 0,
             'unknown', '{}'
           FROM events`,
          [],
        ),
      ),
    );
    const at = toldAt(REFUSED);
    const passed: { readonly kind: string; readonly position: string | undefined }[] = [];

    world.host.wake.fire(made(instant(at)));
    await world.core(
      (core, host, context) =>
        core.runDue(host, {
          context,
          passedOver: (mark) => passed.push({ kind: mark.kind, position: mark.position }),
        }),
      at,
    );

    expect(passed).toEqual([{ kind: "limit_tell", position: "gone" }]);
    expect(limitTellings().map((telling) => telling.refusals.map((each) => each.to))).toEqual([
      [{ kind: "position", position: lead.position, key: "payments/lead" }],
    ]);
    expect(await keptRows()).toMatchObject([
      { sender: lead.position, addressee: "gone", told: 0 },
      { sender: worker.position, addressee: "gone", told: 0 },
      { sender: worker.position, addressee: lead.position, told: 1 },
    ]);
    expect(await limitTellMark()).toEqual(
      [lead.position, worker.position].sort().map((stream) => ({ stream_id: stream, due_at: at + MINUTE })),
    );
  });
});

describe("storage refusing the read of a refusal's recipient", () => {
  it("throws, passing nothing over and telling no one", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    const passed: unknown[] = [];

    const thrown = await world.core(async (_core, host, context) => {
      const refusing = {
        ...host,
        storage: {
          transaction: <T>(work: (tx: StorageTransaction) => Promise<T>) =>
            host.storage.transaction((tx) =>
              work({
                exec: (sql, params) => tx.exec(sql, params),
                query: (sql, params) =>
                  sql.includes("FROM events") && params.includes(lead.position)
                    ? Promise.reject(new Error("storage refused"))
                    : tx.query(sql, params),
              }),
            ),
        },
      };
      return tellLimitsReached(refusing, {
        position: made(positionId(worker.position)),
        context,
        passedOver: (mark) => passed.push(mark),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
    }, toldAt(REFUSED));

    expect(String(thrown)).toBe("Error: storage refused");
    expect(passed).toEqual([]);
    expect(limitTellings()).toEqual([]);
  });
});

describe("a refusal kept anew while the host tells the last", () => {
  it("is left untold, with its mark, and the next run tells it", async () => {
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    const later = REFUSED + DAY;

    world.host.wake.fire(made(instant(later)));
    await world.core(
      (core, host, context) =>
        core.runDue(
          {
            ...host,
            tellPeople: {
              tell: async (telling) => {
                const refused = await core.sendMessage(host, {
                  command: {
                    commandId: made(commandId("during-the-telling")),
                    topology: TOPOLOGY,
                    sender: { kind: "position", position: made(positionId(worker.position)), generation: 1 },
                    to: toPosition(lead),
                    kind: "inform",
                    body: "the next turn",
                  },
                  context: { now: made(instant(later)), newId: () => "unused" },
                });
                expect(refused.ok).toBe(false);
                await host.tellPeople.tell(telling);
              },
            },
          },
          { context, passedOver: unexpected },
        ),
      later,
    );
    const untold = await keptRows();
    const mark = await limitTellMark();
    await alarm(later + MINUTE);

    expect(untold).toMatchObject([{ refused_at: later, told: 0 }]);
    expect(mark).toMatchObject([{ stream_id: worker.position }]);
    expect(limitTellings().map((telling) => telling.refusals.map((each) => each.refusedAt))).toEqual([
      [REFUSED],
      [later],
    ]);
  });
});

describe("the telling's line", () => {
  const to = {
    kind: "position",
    position: made(positionId("p-1")),
    key: made(parsePositionKey("payments/lead")),
  } as const;
  const at = made(instant(START));
  const line = (refusals: readonly ToldRefusal[]) =>
    limitTellingText({ topology: TOPOLOGY, key: "payments/worker", refusals });

  it("says what each limit counted", () => {
    expect(
      line([
        { limit: "mail_not_taken", bound: 50, to, refusedAt: at },
        { limit: "pair_per_hour", bound: 120, to, refusedAt: at },
        { limit: "pair_per_day", bound: 2_500, to, refusedAt: at },
        { limit: "pair_per_day", bound: 2_500, to: { kind: "person_role", role: "owner" }, refusedAt: at },
        { limit: "sender_per_minute", bound: 30, to: { kind: "positions" }, refusedAt: at },
        { limit: "sender_per_hour", bound: 300, to: { kind: "positions" }, refusedAt: at },
        { limit: "sender_per_day", bound: 4_000, to: { kind: "positions" }, refusedAt: at },
      ]),
    ).toBe(
      "In build, payments/worker reached a limit on sending, and a send past it was refused: 50 of its messages to payments/lead not yet taken; 120 messages to payments/lead in an hour; 2500 messages with payments/lead in a day; 2500 messages to the owners in a day; 30 deliveries to positions in a minute; 300 deliveries to positions in an hour; 4000 deliveries to positions in a day.",
    );
  });

  it(`names ${LIMIT_LINE_NAMED} refusals and counts one more`, () => {
    const refusal = { limit: "mail_not_taken", bound: 50, to, refusedAt: at } as const;
    const atBound = line(Array.from({ length: LIMIT_LINE_NAMED }, () => refusal));
    const pastBound = line(Array.from({ length: LIMIT_LINE_NAMED + 1 }, () => refusal));

    expect(atBound.match(/not yet taken/g)).toHaveLength(LIMIT_LINE_NAMED);
    expect(atBound).not.toContain("more");
    expect(pastBound.match(/not yet taken/g)).toHaveLength(LIMIT_LINE_NAMED);
    expect(pastBound).toMatch(/; and 1 more\.$/);
  });
});

describe("a telling due while the deployment's owner has closed the workspace", () => {
  it("is not told while closed, and is told once at the opening with the refusal's own time (#455, part 2)", async () => {
    world.host.identity.signIn("owner-credential", "olu");
    world.host.identity.ownDeployment("owner-credential");
    const owner = { person: "owner-credential" } as const;
    const opened = REFUSED + DAY;
    await fiftyToTheLead();
    await send(worker, toPosition(lead), [REFUSED]);
    resultOf(await world.post("close_workspace", { commandId: "close" }, { ...owner, now: REFUSED + 1 }));

    await alarm(toldAt(REFUSED));
    expect(limitTellings()).toEqual([]);
    expect(await limitTellMark()).toEqual([{ stream_id: worker.position, due_at: toldAt(REFUSED) }]);

    resultOf(await world.post("open_workspace", { commandId: "open" }, { ...owner, now: opened }));
    await alarm(opened);
    await alarm(opened + DAY);

    expect(limitTellings().map((telling) => telling.refusals.map((refusal) => refusal.refusedAt))).toEqual([[REFUSED]]);
    expect(await limitTellMark()).toEqual([]);
  });
});

it("keeps a refusal for the admins and reads it when the alarm runs", async () => {
  const now = made(instant(REFUSED));
  const recipient = { kind: "person_role", role: "admin" } as const;
  await world.core((_core, host) =>
    host.storage.transaction((tx) =>
      keepLimitReached(tx, {
        sender: made(positionId(worker.position)),
        now,
        refusal: {
          code: "send_limit_reached",
          limit: "pair_per_hour",
          recipient,
          bound: SEND_LIMITS.pairPerHour,
          nextAt: made(instant(REFUSED + MINUTE)),
        },
      }),
    ),
  );
  await world.host.wake.callAt(made(instant(REFUSED + LIMIT_TELL_GATHER)));
  await alarm(REFUSED + LIMIT_TELL_GATHER);
  expect(limitTellings()[0]?.refusals).toMatchObject([{ to: recipient }]);
});
