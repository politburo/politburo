import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import type { NewEvent } from "../event/event.ts";
import { grantSet } from "../grant-set/grant-set.ts";
import { CHARTER_CHANGED, CHARTER_HEADER, CHARTER_READS } from "../http-route/http-route.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { TopologyApplied } from "../topology/topology.ts";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import {
  appliedTopologyAnswer,
  fetchedCharterAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "./http-operations.ts";

// Given a lead's session bound over HTTP, and a later version of its topology
// that its position is carried to, when the session receives or sends a
// heartbeat, then the answer's header says whether its charter changed, and
// its body is one the released CLI reads. The later version and the move
// are given as events, so each test makes the version it needs; a session
// told after a real re-apply is tested in the CLI's listen tests (#207).

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;

const LEAD_ONLY = { payments: { lead: { role: "lead" } } };
/** A worker the lead may direct, which changes the lead's charter. */
const WITH_WORKER = { payments: { lead: { role: "lead" }, worker: { role: "worker" } } };

/**
 * How the released CLI, 0.4.1, reads an answer, copied from its published
 * build: the envelope and the receive and heartbeat answers are strict, so a
 * key added to any of them would fail every receive of a session that has
 * not moved its pin. The change rides in a header for that reason.
 */
const RELEASED = {
  envelope: z.strictObject({ result: z.unknown() }),
  received: z.strictObject({
    notices: z.array(z.strictObject({ delivery: z.string(), message: z.string(), cursor: z.int() })),
    next: z.int(),
  }),
  heartbeat: z.strictObject({}),
};

/** The lead's position id and its session's token, once bound over HTTP. */
async function boundLead(): Promise<{ readonly position: string; readonly token: string }> {
  const applied = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: { topology: "build", teams: LEAD_ONLY } },
        ADA,
      ),
    ),
  );
  const [lead] = applied.positions;
  if (lead === undefined) throw new Error("The apply made no position");
  const issued = await world.post(
    "issue_enrolment_code",
    { commandId: "issue", topology: "build", position: lead.id },
    ADA,
  );
  const { code } = issuedEnrolmentCodeAnswer.parse(resultOf(issued));
  const reported = reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId: "report", code })));
  return { position: lead.id, token: reported.token };
}

/** Appends version 2 of `build`, holding `teams`, and carries the lead's position to it. */
async function carriedTo(position: string, teams: object): Promise<void> {
  const document = normaliseTopology({ topology: "build", teams });
  if (!document.ok) throw new Error("The given topology does not normalise");
  const first = (await world.log()).find((event) => event.type === "TopologyApplied");
  if (first === undefined) throw new Error("No topology was applied");
  const payload = z.object({ appliedBy: z.object({ kind: z.literal("person"), id: z.string() }) }).parse(first.payload);
  const keys = document.value.positions.map((each) => each.key);
  const applied: TopologyApplied = {
    type: "TopologyApplied",
    v: 4,
    stream: { kind: "topology", id: "build" },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(20_000)),
    commandId: command("apply-2"),
    payload: {
      version: 2,
      document: document.value,
      grants: grantSet(document.value),
      positions: keys.map((key) => ({
        key,
        id: made(positionId(key === "payments/lead" ? position : "position-worker")),
      })),
      added: keys.filter((key) => key !== "payments/lead"),
      kept: keys.filter((key) => key === "payments/lead"),
      retired: [],
      terminated: [],
      appliedBy: payload.appliedBy,
    },
  };
  const moved: NewEvent = {
    type: "PositionVersionApplied",
    v: 1,
    stream: { kind: "position", id: position },
    assertedBy: { kind: "control_plane" },
    occurredAt: made(instant(20_000)),
    commandId: command("apply-2"),
    payload: { topologyVersion: 2 },
  };
  await world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      for (const event of [applied, moved]) {
        const version = (await core.readStream(tx, event.stream)).length;
        const appended = await core.appendEvents(tx, {
          stream: event.stream,
          expectedVersion: version,
          recordedAt: made(instant(20_000)),
          events: [event],
        });
        if (!appended.ok) throw new Error(`Given events did not append: ${appended.error.code}`);
      }
    }),
  );
}

function bearer(token: string, now = 30_000): PostOptions {
  return { authorization: `Bearer ${token}`, now };
}

// A receive from a client that reads the charter header, as this CLI is, unless `reads` says not.
function receive(token: string, reads: "reads" | "does not read" = "reads"): Promise<Answer> {
  const headers = reads === "reads" ? { [CHARTER_HEADER]: CHARTER_READS } : {};
  return world.post("receive", { topology: "build", after: 0, wait: 60_000 }, { ...bearer(token), headers });
}

function heartbeat(token: string): Promise<Answer> {
  return world.post("heartbeat", {}, bearer(token));
}

describe("a session's receive and heartbeat answers", () => {
  it("carry no charter header while its charter has not changed, and the released CLI reads them", async () => {
    const { token } = await boundLead();

    const received = await world.post("receive", { topology: "build", after: 0 }, bearer(token));
    const beat = await heartbeat(token);

    expect([received.status, beat.status]).toEqual([200, 200]);
    expect([received.headers.get(CHARTER_HEADER), beat.headers.get(CHARTER_HEADER)]).toEqual([null, null]);
    expect(RELEASED.received.parse(RELEASED.envelope.parse(received.body).result)).toEqual({ notices: [], next: 0 });
    expect(RELEASED.heartbeat.parse(RELEASED.envelope.parse(beat.body).result)).toEqual({});
  });

  it("say in their header that the charter changed, in a body the released CLI still reads", async () => {
    const { position, token } = await boundLead();
    await carriedTo(position, WITH_WORKER);

    const received = await receive(token);
    const beat = await heartbeat(token);

    expect([received.headers.get(CHARTER_HEADER), beat.headers.get(CHARTER_HEADER)]).toEqual([
      CHARTER_CHANGED,
      CHARTER_CHANGED,
    ]);
    expect(RELEASED.received.parse(RELEASED.envelope.parse(received.body).result)).toEqual({ notices: [], next: 0 });
    expect(RELEASED.heartbeat.parse(RELEASED.envelope.parse(beat.body).result)).toEqual({});
  });

  it("answer a receive at once when the charter changed, holding no wait though none has mail", async () => {
    const { position, token } = await boundLead();
    await carriedTo(position, WITH_WORKER);

    const received = await receive(token);

    expect(received.wait).toBeUndefined();
  });

  it("hold a receive with no mail when the charter changed, for a client that does not read the header", async () => {
    const { position, token } = await boundLead();
    await carriedTo(position, WITH_WORKER);

    const received = await receive(token, "does not read");

    // Told all the same, at the hold's end: a released CLI passes the header over and fetches nothing, so
    // answering it at once would leave it never held again.
    expect(received.wait).toMatchObject({ position: expect.any(String) });
    expect(received.headers.get(CHARTER_HEADER)).toBe(CHARTER_CHANGED);
  });

  it("hold a request whose charter header names another value, as one that does not read it", async () => {
    const { position, token } = await boundLead();
    await carriedTo(position, WITH_WORKER);

    const received = await world.post(
      "receive",
      { topology: "build", after: 0, wait: 60_000 },
      { ...bearer(token), headers: { [CHARTER_HEADER]: "Reads" } },
    );

    expect(received.wait).toMatchObject({ position: expect.any(String) });
  });

  it("hold a receive with no mail as before while the charter has not changed", async () => {
    const { token } = await boundLead();

    const received = await receive(token);

    expect(received.wait).toMatchObject({ position: expect.any(String) });
  });

  it("carry no charter header once the session has fetched the new charter", async () => {
    const { position, token } = await boundLead();
    await carriedTo(position, WITH_WORKER);

    const fetched = fetchedCharterAnswer.parse(
      resultOf(await world.post("fetch_charter", { commandId: "charter" }, bearer(token))),
    );
    const received = await receive(token);
    const beat = await heartbeat(token);

    expect(fetched.version).toBe(2);
    expect([received.headers.get(CHARTER_HEADER), beat.headers.get(CHARTER_HEADER)]).toEqual([null, null]);
  });

  it("carry no charter header on a refusal, though the charter changed", async () => {
    const { position, token } = await boundLead();
    await carriedTo(position, WITH_WORKER);

    const refused = await world.post("receive", { topology: "build", after: -1 }, bearer(token));

    expect(refused.status).toBe(400);
    expect(refused.headers.get(CHARTER_HEADER)).toBeNull();
  });
});
