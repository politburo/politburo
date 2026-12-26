import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Answer, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { deliveryId } from "../delivery-id/delivery-id.ts";
import { DUE_RETRY } from "../due/due.ts";
import type { CallContext } from "../handler/call-context.ts";
import type { PassedOver } from "../run-due/run-due.ts";
import type { Storage } from "../storage/storage.ts";
import { instant } from "../time/time.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  type ReportedInAnswer,
  reportedInAnswer,
  sentAnswer,
} from "./http-operations.ts";

// Given three builders applied, a session bound to the lead and to the second
// builder, and the lead's mail to the third, which no session holds, when the
// owner applies the file with fewer builders, then the apply marks the
// returns of each position it retires due a retry after it and asks wake for
// that time before and after its command; its own run of the returns takes
// the mark away, and a run cut off leaves it for the alarm's `runDue`, so no
// owner has to send the apply again (#330, point 2).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const builders = (count: number) => ({
  topology: "build",
  teams: { politburo: { lead: { role: "lead" }, builders: { role: "worker", count } } },
});
const REPORTED_AT = 10_000;
const REAPPLIED_AT = 20_000;
const RETURNS_DUE = REAPPLIED_AT + DUE_RETRY;

type Running = { readonly ids: ReadonlyMap<string, string>; readonly mail: string };

function apply(commandId: string, document: object): Promise<Answer> {
  return world.post(
    "apply_topology",
    { commandId, topology: "build", baseVersion: 1, document },
    { ...ADA, now: REAPPLIED_AT },
  );
}

async function reportIn(position: string, name: string): Promise<ReportedInAnswer> {
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: `issue-${name}`, topology: "build", position },
    { ...ADA, now: REPORTED_AT },
  );
  const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
  return reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${name}`, code }, { now: REPORTED_AT })),
  );
}

/** Three builders applied, sessions bound to the lead and the second, and the lead's mail to the third open. */
async function running(): Promise<Running> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: builders(3) },
        { ...ADA, now: 5_000 },
      ),
    ),
  );
  const ids = new Map(applied.positions.map((position) => [position.key, position.id]));
  const lead = await reportIn(idOf(ids, "politburo/lead"), "lead");
  await reportIn(idOf(ids, "politburo/builders-2"), "builders-2");
  const sent = sentAnswer.parse(
    resultOf(
      await world.post(
        "send",
        {
          commandId: "mail",
          topology: "build",
          to: { kind: "position", position: idOf(ids, "politburo/builders-3") },
          kind: "direct",
          body: "Ship it.",
        },
        { authorization: `Bearer ${lead.token}`, now: REPORTED_AT },
      ),
    ),
  );
  const [mail] = sent.deliveries;
  if (mail === undefined) throw new Error("The send made no delivery");
  return { ids, mail };
}

function idOf(ids: ReadonlyMap<string, string>, key: string): string {
  const found = ids.get(key);
  if (found === undefined) throw new Error(`No position ${key}`);
  return found;
}

async function statusOf(delivery: string): Promise<string> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const { state } = (await core.load(tx, core.Delivery, made(deliveryId(delivery)))).model;
      return state.status === "returned" ? `returned: ${state.returned.reason}` : state.status;
    }),
  );
}

/** The apply's own marks: an `unasked` mark, which a report-in writes for mail sent before it, is change 3's, tested in `http-ask-lapse.test.ts`. */
async function dueRows(): Promise<readonly unknown[]> {
  return world.core((_core, host) =>
    host.storage.transaction((tx) =>
      tx.query("SELECT kind, stream_id, due_at FROM due WHERE kind <> 'unasked' ORDER BY stream_id", []),
    ),
  );
}

/**
 * Applies `document` at base 1 through a storage that fails the transaction
 * at `index`, counted from 0, as a restart between two would: the look is the
 * first, the command the second and the read of the first position's mail to
 * return the third.
 */
async function applyCutOff(document: object, index: number, terminate?: "removed"): Promise<void> {
  await expect(
    world.core(async (core, host) => {
      let count = 0;
      let ids = 0;
      const context: CallContext = {
        now: made(instant(REAPPLIED_AT)),
        newId: () => {
          ids += 1;
          return `cut-${ids}`;
        },
      };
      const storage: Storage = {
        transaction: (work) => {
          const at = count;
          count += 1;
          return at === index ? Promise.reject(new Error("Cut off")) : host.storage.transaction(work);
        },
      };
      return core.applyTopology(
        { ...host, storage },
        {
          command: {
            commandId: command("reapply"),
            topology: made(core.topologyName("build")),
            baseVersion: 1,
            document,
            appliedBy: { kind: "person", id: "ada" },
            ...(terminate === undefined ? {} : { terminate }),
          },
          context,
        },
      );
    }, REAPPLIED_AT),
  ).rejects.toThrow("Cut off");
}

/** The alarm's call: fires the fake wake at `at` and runs `runDue` at that time, as the host does. */
async function alarm(at: number): Promise<void> {
  world.host.wake.fire(made(instant(at)));
  await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), at);
}

function unexpected(passed: PassedOver): void {
  throw new Error(`A mark's work threw: ${passed.kind} for ${passed.position}`, { cause: passed.error });
}

describe("an apply that retires a position", () => {
  it("marks its returns due a retry after it, asks wake for that time before and after, and takes the mark away once returned", async () => {
    const { mail } = await running();
    const asked = world.host.wake.asked.length;

    expect(resultOf(await apply("reapply", builders(2)))).toMatchObject({ version: 2 });

    expect(world.host.wake.asked.slice(asked)).toEqual([RETURNS_DUE, RETURNS_DUE]);
    expect(await dueRows()).toEqual([]);
    expect(await statusOf(mail)).toBe("returned: no_session");
  });

  it("cut off before its returns leaves a mark for each position it retired, which the alarm finishes", async () => {
    const { ids, mail } = await running();

    await applyCutOff(builders(1), 2);

    // The second builder drains, its session bound, and so is not retired.
    expect(await dueRows()).toEqual([
      { kind: "returns", stream_id: idOf(ids, "politburo/builders-3"), due_at: RETURNS_DUE },
    ]);
    expect(await statusOf(mail)).toBe("created");

    // A run a millisecond before the mark's time, as an earlier time waiting would give, finds nothing due.
    await world.core((core, host, context) => core.runDue(host, { context, passedOver: unexpected }), RETURNS_DUE - 1);

    expect(await dueRows()).toHaveLength(1);
    expect(await statusOf(mail)).toBe("created");

    await alarm(RETURNS_DUE);

    expect(await dueRows()).toEqual([]);
    expect(await statusOf(mail)).toBe("returned: no_session");
  });

  it("terminating a held key, cut off before its returns, marks them as it marks an unheld key's", async () => {
    const { ids } = await running();

    await applyCutOff(builders(1), 2, "removed");

    expect(await dueRows()).toEqual(
      ["politburo/builders-2", "politburo/builders-3"]
        .map((key) => ({ kind: "returns", stream_id: idOf(ids, key), due_at: RETURNS_DUE }))
        .sort((a, b) => a.stream_id.localeCompare(b.stream_id)),
    );
  });

  it("cut off before its command commits has asked wake for the returns and marks nothing", async () => {
    await running();
    const asked = world.host.wake.asked.length;

    await applyCutOff(builders(2), 1);

    expect(await dueRows()).toEqual([]);
    expect(world.host.wake.asked.slice(asked)).toEqual([RETURNS_DUE]);
  });

  it("sent again asks wake once more, after its command, and marks nothing more", async () => {
    await running();
    await apply("reapply", builders(2));
    const asked = world.host.wake.asked.length;

    expect(resultOf(await apply("reapply", builders(2)))).toMatchObject({ version: 2 });

    expect(world.host.wake.asked.slice(asked)).toEqual([RETURNS_DUE]);
    expect(await dueRows()).toEqual([]);
  });
});

describe("an apply that retires no position", () => {
  it("that removes no key asks wake nothing and marks nothing", async () => {
    await running();
    const asked = world.host.wake.asked.length;

    expect(resultOf(await apply("reapply", builders(4)))).toMatchObject({ version: 2 });

    expect(world.host.wake.asked.slice(asked)).toEqual([]);
    expect(await dueRows()).toEqual([]);
  });

  it("that only drains a held key asks wake before its command alone, costing an alarm that finds no mark", async () => {
    const { ids } = await running();
    await reportIn(idOf(ids, "politburo/builders-3"), "builders-3");
    const asked = world.host.wake.asked.length;

    expect(resultOf(await apply("reapply", builders(2)))).toMatchObject({ version: 2 });

    expect(world.host.wake.asked.slice(asked)).toEqual([RETURNS_DUE]);
    expect(await dueRows()).toEqual([]);
  });
});
