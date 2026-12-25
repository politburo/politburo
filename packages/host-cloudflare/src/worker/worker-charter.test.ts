import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  appendEvents,
  appliedTopologyAnswer,
  CHARTER_CHANGED,
  CHARTER_HEADER,
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
  DRAIN_READS,
  DRAIN_TOLD,
  grantSet,
  issuedEnrolmentCodeAnswer,
  type NewEvent,
  normaliseTopology,
  readStream,
  reportedInAnswer,
} from "@politburo/core";
import { describe, expect, it } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";

// Given a lead's session bound through the Worker, and a later version of its
// topology its position is carried to, when the session sends a heartbeat or
// receives through the Worker, then the core's charter header reaches it: the
// Worker and the object pass on the header of the response the core made. The
// later version and the move are appended inside the object, so the test
// makes the version it needs; a re-apply that changes a bound session's
// charter is tested end to end in the CLI's `listen` tests (#207).

const ORIGIN = "https://politburo.invalid";
const LEAD_ONLY = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };
/** A worker the lead may direct, which changes the lead's charter. */
const WITH_WORKER = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

const OWNER_TOKEN = env.OWNER_TOKEN;
if (OWNER_TOKEN === undefined) throw new Error("The test configuration sets OWNER_TOKEN");

async function post(
  workspace: string,
  request: {
    readonly operation: string;
    readonly body: unknown;
    readonly authorization?: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
): Promise<Response> {
  const { operation, body, authorization, headers } = request;
  return exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: JSON.stringify(body),
    }),
  );
}

async function resultOf(response: Response): Promise<unknown> {
  const body: unknown = await response.json();
  if (response.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${response.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

function inWorkspace<T>(workspace: string, run: (instance: WorkspaceObject) => Promise<T>): Promise<T> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), run);
}

/** Applies LEAD_ONLY and binds a session to its lead; the lead's position and the session's token. */
async function boundLead(workspace: string): Promise<{ readonly position: string; readonly token: string }> {
  const owner = `Owner ${OWNER_TOKEN}`;
  const applied = appliedTopologyAnswer.parse(
    await resultOf(
      await post(workspace, {
        operation: "apply_topology",
        body: { commandId: "apply", topology: "build", baseVersion: 0, document: LEAD_ONLY },
        authorization: owner,
      }),
    ),
  );
  const [lead] = applied.positions;
  if (lead === undefined) throw new Error("The apply made no position");
  const { code } = issuedEnrolmentCodeAnswer.parse(
    await resultOf(
      await post(workspace, {
        operation: "issue_enrolment_code",
        body: { commandId: "issue", topology: "build", position: lead.id },
        authorization: owner,
      }),
    ),
  );
  const reported = reportedInAnswer.parse(
    await resultOf(await post(workspace, { operation: "report_in", body: { commandId: "report", code } })),
  );
  return { position: lead.id, token: reported.token };
}

/** Appends version 2, holding WITH_WORKER, and carries the lead's position to it, inside the object. */
function carriedOn(workspace: string, position: string): Promise<void> {
  return inWorkspace(workspace, ({ storage }) =>
    storage.transaction(async (tx) => {
      const [first] = await readStream(tx, { kind: "topology", id: "build" });
      if (first === undefined) throw new Error("No topology was applied");
      const document = normaliseTopology(WITH_WORKER);
      if (!document.ok) throw new Error("The given topology does not normalise");
      const keys = document.value.positions.map((each) => each.key);
      const { appliedBy } = first.payload;
      const applied: NewEvent = {
        type: "TopologyApplied",
        v: 5,
        stream: { kind: "topology", id: "build" },
        assertedBy: first.assertedBy,
        occurredAt: first.occurredAt,
        commandId: first.commandId,
        payload: {
          version: 2,
          document: document.value,
          grants: grantSet(document.value),
          positions: keys.map((key) => ({ key, id: key === "payments/lead" ? position : "position-worker" })),
          added: keys.filter((key) => key !== "payments/lead"),
          kept: ["payments/lead"],
          retired: [],
          terminated: [],
          appliedBy: appliedBy ?? null,
        },
      };
      const moved: NewEvent = {
        type: "PositionVersionApplied",
        v: 1,
        stream: { kind: "position", id: position },
        assertedBy: first.assertedBy,
        occurredAt: first.occurredAt,
        commandId: first.commandId,
        payload: { topologyVersion: 2 },
      };
      for (const event of [applied, moved]) {
        const expectedVersion = (await readStream(tx, event.stream)).length;
        const appended = await appendEvents(tx, {
          stream: event.stream,
          expectedVersion,
          recordedAt: first.recordedAt,
          events: [event],
        });
        if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      }
    }),
  );
}

/**
 * Appends a drain of the lead's position, for the generation bound, at a version 2 no apply made, inside the object,
 * with the last instant given, where one is.
 */
function drained(workspace: string, position: string, ...drainEndsBy: readonly [] | readonly [number]): Promise<void> {
  return inWorkspace(workspace, ({ storage }) =>
    storage.transaction(async (tx) => {
      const events = await readStream(tx, { kind: "position", id: position });
      const [first] = events;
      if (first === undefined) throw new Error("No position was created");
      const drain: NewEvent = {
        type: "PositionDrainApplied",
        v: 2,
        stream: { kind: "position", id: position },
        assertedBy: { kind: "control_plane" },
        occurredAt: first.occurredAt,
        commandId: first.commandId,
        payload: {
          topologyVersion: 2,
          generation: 1,
          ...(drainEndsBy.length === 0 ? {} : { drainEndsBy: drainEndsBy[0] }),
        },
      };
      const appended = await appendEvents(tx, {
        stream: drain.stream,
        expectedVersion: events.length,
        recordedAt: first.recordedAt,
        events: [drain],
      });
      if (!appended.ok) throw new Error(`The given drain did not append: ${appended.error.code}`);
    }),
  );
}

describe("the Worker", () => {
  it("passes on the drain header of a heartbeat to a draining session whose client reads it (#257)", async () => {
    const workspace = "drain-told";
    const { position, token } = await boundLead(workspace);
    const asked = { authorization: `Bearer ${token}`, headers: { [DRAIN_HEADER]: DRAIN_READS } };
    const before = await post(workspace, { operation: "heartbeat", body: {}, ...asked });
    await before.body?.cancel();

    await drained(workspace, position);
    const beat = await post(workspace, { operation: "heartbeat", body: {}, ...asked });

    expect(before.headers.get(DRAIN_HEADER)).toBeNull();
    expect(beat.headers.get(DRAIN_HEADER)).toBe(DRAIN_TOLD);
    expect([beat.headers.get(DRAIN_ENDS_BY_HEADER), beat.headers.get(DRAIN_LEFT_HEADER)]).toEqual([null, null]);
    expect(await resultOf(beat)).toEqual({});
  });

  // Its own timeout, as the charter's test below has: the receive is held for its whole second of real time. The
  // time left is the server's at the answer, which a hold serves afresh when it ends, so the instant it was measured
  // at, the limit less the time left, falls a whole wait after the receive was sent (#362).
  it("passes on the drain's limit and the time left at the answer, of a heartbeat and of a held receive (#362)", async () => {
    const workspace = "drain-limit-told";
    const { position, token } = await boundLead(workspace);
    const asked = { authorization: `Bearer ${token}`, headers: { [DRAIN_HEADER]: DRAIN_READS } };
    const drainEndsBy = Date.now() + 60 * 60 * 1_000;

    await drained(workspace, position, drainEndsBy);
    const beatSent = Date.now();
    const beat = await post(workspace, { operation: "heartbeat", body: {}, ...asked });
    const sent = Date.now();
    const received = await post(workspace, {
      operation: "receive",
      body: { topology: "build", after: 0, wait: 1_000 },
      ...asked,
    });

    const answered = Date.now();

    for (const answer of [beat, received]) {
      expect(answer.headers.get(DRAIN_HEADER)).toBe(DRAIN_TOLD);
      expect(answer.headers.get(DRAIN_ENDS_BY_HEADER)).toBe(String(drainEndsBy));
      // Read as digits, so a header left out, which `Number(null)` reads as 0, fails here and not as a deadline.
      expect(answer.headers.get(DRAIN_LEFT_HEADER)).toMatch(/^\d+$/);
    }
    // Measured at the answer, so between a whole wait after the receive was sent and the answer's arrival: a time
    // left too large fails the first bound, and one too small, as a header left out would be, the second.
    const measuredAt = drainEndsBy - Number(received.headers.get(DRAIN_LEFT_HEADER));
    expect(measuredAt).toBeGreaterThanOrEqual(sent + 1_000);
    expect(measuredAt).toBeLessThanOrEqual(answered);
    // The heartbeat's time left was measured between its sending and its answer, so a time left too small fails too.
    const beatAt = drainEndsBy - Number(beat.headers.get(DRAIN_LEFT_HEADER));
    expect(beatAt).toBeGreaterThanOrEqual(beatSent);
    expect(beatAt).toBeLessThanOrEqual(sent);
    expect([await resultOf(beat), await resultOf(received)]).toEqual([{}, { notices: [], next: 0 }]);
  }, 30_000);

  // Its own timeout: the receive, sent without the header that asks to be answered at once, is held for its whole
  // second of real time, which no clock of the test's own can stand in for inside the object (#268).
  it("passes on the charter header of a heartbeat and a receive once the session's charter changed", async () => {
    const workspace = "charter-changed";
    const { position, token } = await boundLead(workspace);
    const bearer = `Bearer ${token}`;
    const before = await post(workspace, { operation: "heartbeat", body: {}, authorization: bearer });
    await before.body?.cancel();

    await carriedOn(workspace, position);
    const beat = await post(workspace, { operation: "heartbeat", body: {}, authorization: bearer });
    const received = await post(workspace, {
      operation: "receive",
      body: { topology: "build", after: 0, wait: 1_000 },
      authorization: bearer,
    });

    expect(before.headers.get(CHARTER_HEADER)).toBeNull();
    expect([beat.headers.get(CHARTER_HEADER), received.headers.get(CHARTER_HEADER)]).toEqual([
      CHARTER_CHANGED,
      CHARTER_CHANGED,
    ]);
    expect([await resultOf(beat), await resultOf(received)]).toEqual([{}, { notices: [], next: 0 }]);
  }, 30_000);
});
