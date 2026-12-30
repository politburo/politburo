import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import {
  appliedTopologyAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
  topologyPlanAnswer,
} from "../http-operations/http-operations.ts";
import { CHARTER_CHANGED, CHARTER_HEADER } from "../http-route/http-route.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { parsePositionKey } from "../topology-document/topology-names.ts";

// Given a topology ada applied with every position bound, and a document
// planned over it, when the planned version is given as applied and each kept
// position carried to it, then the plan's list of sessions holding an older
// charter is the set the server tells, asked through each session's own
// heartbeat. Both come from one function; the property holds the plan to what
// a session is told, an independent reading of the same events. The later
// version and the moves are given as events, so the property can draw versions
// a document would take many applies to reach (#207).

const ADA = { person: "ada-credential" } as const;

/** A lead and two workers in `payments`, and a lead in `ops` beside it. */
const BASE = {
  topology: "build",
  teams: {
    payments: { lead: { role: "lead" }, worker: { role: "worker", count: 2 } },
    ops: { lead: { role: "lead" } },
  },
};

type Shape = {
  readonly lead: boolean;
  readonly workers: number;
  readonly ops: boolean;
  readonly opsWorker: boolean;
};

/** A document over the same topology, keeping, dropping or adding positions in each team. */
function documentOf(shape: Shape): object {
  const payments = {
    ...(shape.lead ? { lead: { role: "lead" } } : {}),
    ...(shape.workers > 0 ? { worker: { role: "worker", count: shape.workers } } : {}),
  };
  const ops = { lead: { role: "lead" }, ...(shape.opsWorker ? { worker: { role: "worker" } } : {}) };
  return {
    topology: "build",
    teams: { ...(Object.keys(payments).length > 0 ? { payments } : {}), ...(shape.ops ? { ops } : {}) },
  };
}

const shapes: fc.Arbitrary<Shape> = fc
  .record({ lead: fc.boolean(), workers: fc.integer({ min: 0, max: 3 }), ops: fc.boolean(), opsWorker: fc.boolean() })
  .filter((shape) => shape.lead || shape.workers > 0 || shape.ops);

/** Applies BASE and binds a session to each of its positions; the token of each, by key. */
async function staffed(world: HttpWorld): Promise<{ readonly tokens: ReadonlyMap<string, string> }> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: BASE },
        ADA,
      ),
    ),
  );
  const tokens = new Map<string, string>();
  for (const { key, id } of applied.positions) {
    const issued = await world.post(
      "issue_enrolment_code",
      { commandId: `issue-${id}`, topology: "build", position: id },
      ADA,
    );
    const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
    const reported = await world.post("report_in", { commandId: `report-${id}`, code }, { now: 20_000 });
    tokens.set(key, reportedInAnswer.parse(resultOf(reported)).token);
  }
  return { tokens };
}

/** Gives version 2 as applied from `document`, and carries every kept position to it. */
async function givenApplied(world: HttpWorld, document: object): Promise<void> {
  const normalised = normaliseTopology(document);
  if (!normalised.ok) throw new Error("The planned document does not normalise");
  const first = (await world.log()).find((event) => event.type === "TopologyApplied");
  if (first === undefined) throw new Error("No topology was applied");
  const before = z
    .object({
      positions: z.array(z.object({ key: z.string(), id: z.string() })),
      appliedBy: z.object({ kind: z.literal("person"), id: z.string() }),
    })
    .parse(first.payload);
  const ids = new Map(before.positions.map(({ key, id }) => [key, id]));
  const keys = normalised.value.positions.map((position) => position.key);
  const applied: TopologyApplied = {
    type: "TopologyApplied",
    v: 6,
    stream: { kind: "topology", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(30_000)),
    commandId: command("apply-2"),
    payload: {
      version: 2,
      document: normalised.value,
      grants: grantSet(normalised.value),
      positions: keys.map((key) => ({ key, id: made(positionId(ids.get(key) ?? `new-${key.replace("/", "-")}`)) })),
      added: keys.filter((key) => !ids.has(key)),
      kept: keys.filter((key) => ids.has(key)),
      // A key the document no longer holds is retired, as the version before held it.
      retired: before.positions
        .filter(({ key }) => !keys.some((each) => each === key))
        .map(({ key, id }) => ({ key: made(parsePositionKey(key)), id: made(positionId(id)) })),
      terminated: [],
      appliedBy: before.appliedBy,
    },
  };
  const moves: NewEvent[] = keys.flatMap((key) => {
    const id = ids.get(key);
    return id === undefined
      ? []
      : [
          {
            type: "PositionVersionApplied",
            v: 1,
            stream: { kind: "position", id },
            assertedBy: { kind: "control_plane" },
            occurredAt: made(instant(30_000)),
            commandId: command("apply-2"),
            payload: { topologyVersion: 2 },
          } satisfies NewEvent,
        ];
  });
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      for (const event of [applied, ...moves]) {
        const version = (await core.readStream(tx, event.stream)).length;
        const appended = await core.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: version,
          recordedAt: made(instant(30_000)),
          events: [event],
        });
        if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      }
    }),
  );
}

describe("a plan's list of sessions holding an older charter", () => {
  it("lists all four older charters after the first admin binding even for an unchanged document", async () => {
    const world = httpWorld();
    try {
      world.host.identity.signIn(ADA.person, "issuer");
      const { tokens } = await staffed(world);
      const older = async () =>
        topologyPlanAnswer.parse(
          resultOf(await world.post("plan_topology", { topology: "build", document: BASE }, ADA)),
        ).consequences.olderCharters;
      expect(await older()).toEqual([]);
      const stream = { kind: "role-bindings", id: "build" };
      const binder = { kind: "person", id: "issuer" } as const;
      const at = made(instant(30_000));
      await world.core((core, host) =>
        host.storage.transaction(async (tx) => {
          made(
            await core.appendEvents(tx, {
              stream,
              expectedVersion: 1,
              recordedAt: at,
              events: [
                {
                  stream,
                  type: "RoleBound",
                  v: 2,
                  commandId: command("bind-admin"),
                  occurredAt: at,
                  assertedBy: binder,
                  payload: { person: "holder", role: "admin", boundBy: binder },
                },
              ],
            }),
          );
        }),
      );
      expect(tokens.size).toBe(4);
      expect(await older()).toEqual([...tokens.keys()].map((key) => ({ key, generation: 1 })));
    } finally {
      world.dispose();
    }
  });

  it("judges a kept position by the role the document gives it, a change a re-apply refuses included", async () => {
    const world = httpWorld();
    try {
      world.host.identity.signIn("ada-credential", "ada");
      await staffed(world);
      // The same keys, with payments' second worker made a lead. A worker's
      // charter in this document is the one worker-2 holds, so only a plan
      // that judges worker-2 by the role it gives it lists worker-2.
      const document = {
        topology: "build",
        teams: {
          payments: { lead: { role: "lead" }, "worker-1": { role: "worker" }, "worker-2": { role: "lead" } },
          ops: { lead: { role: "lead" } },
        },
      };

      const plan = topologyPlanAnswer.parse(
        resultOf(await world.post("plan_topology", { topology: "build", document }, ADA)),
      );

      expect(plan.consequences.positions.map(({ key, fate }) => [key, fate])).toContainEqual([
        "payments/worker-2",
        "kept",
      ]);
      expect(plan.consequences.olderCharters).toContainEqual({ key: "payments/worker-2", generation: 1 });
      expect(plan.consequences.olderCharters).not.toContainEqual({ key: "payments/worker-1", generation: 1 });
    } finally {
      world.dispose();
    }
  });

  it("is the set of sessions told their charter changed once the plan is applied", async () => {
    const seen = { told: 0, untold: 0 };
    await fc.assert(
      fc.asyncProperty(shapes, async (shape) => {
        const world = httpWorld();
        try {
          world.host.identity.signIn("ada-credential", "ada");
          const { tokens } = await staffed(world);
          const document = documentOf(shape);
          const plan = topologyPlanAnswer.parse(
            resultOf(await world.post("plan_topology", { topology: "build", document }, ADA)),
          );

          await givenApplied(world, document);
          const told: { key: string; generation: number }[] = [];
          for (const { key, fate } of plan.consequences.positions) {
            const token = tokens.get(key);
            if (fate !== "kept" || token === undefined) continue;
            const beat = await world.post("heartbeat", {}, { authorization: `Bearer ${token}`, now: 40_000 });
            if (beat.headers.get(CHARTER_HEADER) === CHARTER_CHANGED) told.push({ key, generation: 1 });
            else seen.untold += 1;
          }
          seen.told += told.length;

          expect(plan.consequences.olderCharters).toEqual(told);
        } finally {
          world.dispose();
        }
      }),
      { numRuns: 40 },
    );
    // The property must meet both answers, or it could pass with either alone.
    expect(seen.told).toBeGreaterThan(0);
    expect(seen.untold).toBeGreaterThan(0);
  }, 120_000);
});
