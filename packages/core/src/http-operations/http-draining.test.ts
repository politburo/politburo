import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import type { DrainingSessionCall } from "../http-caller/http-caller.ts";
import {
  DRAIN_ENDS_BY_HEADER,
  DRAIN_HEADER,
  DRAIN_LEFT_HEADER,
  DRAIN_READS,
  DRAIN_TOLD,
} from "../http-route/http-route.ts";
import { lastHeardFrom } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import {
  appliedTopologyAnswer,
  DRAINING_SESSION_CALLS,
  OPERATIONS,
  type OperationName,
  sentAnswer,
} from "./http-operations.ts";

// Given a worker whose position drains, after an apply that retired its key,
// and a lead that holds its position, when either session calls a route, then
// the worker's token is served only on the routes that let it hand over and
// refused as `position_draining` on every other, before the operation runs,
// and the lead's is served as before (#257).

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  ({ lead, worker } = await drainingWorker(world));
});
afterEach(() => world.dispose());

/**
 * The routes a draining session may call, written out apart from the table
 * so that a route moved from one class to another fails here, and a route
 * added to the table without being added here fails too.
 */
const EXPECTED: { readonly [Name in OperationName]: DrainingSessionCall } = {
  apply_topology: "refused",
  export_topology: "refused",
  plan_topology: "refused",
  issue_enrolment_code: "refused",
  issue_role_invite: "refused",
  issue_standing_invite: "refused",
  list_standing_invites: "refused",
  revoke_standing_invite: "refused",
  report_in: "reads_no_token",
  bind_role: "refused",
  unbind_role: "refused",
  reply: "allowed",
  send: "allowed",
  receive: "allowed",
  fetch: "allowed",
  fetch_return: "allowed",
  list_returns: "allowed",
  list_unacked: "allowed",
  fetch_sent: "allowed",
  list_sent: "allowed",
  ack_receipt: "allowed",
  ack_processing: "allowed",
  issue_mailbox_token: "allowed",
  heartbeat: "allowed",
  fetch_charter: "allowed",
  list_positions: "allowed",
  hand_over: "allowed",
  end_drain: "refused",
  end_session: "refused",
  close_workspace: "refused",
  open_workspace: "refused",
  workspace_positions: "refused",
};

const ROUTES: readonly OperationName[] = Object.keys(OPERATIONS).filter(isRoute);

function isRoute(name: string): name is OperationName {
  return Object.hasOwn(OPERATIONS, name);
}

const errorCode = z.object({ error: z.object({ code: z.string() }) });

function codeOf(body: unknown): string | undefined {
  const parsed = errorCode.safeParse(body);
  return parsed.success ? parsed.data.error.code : undefined;
}

describe("the class of each route for a draining session", () => {
  it("is the one written out here, for every route and no other", () => {
    expect(DRAINING_SESSION_CALLS).toEqual(EXPECTED);
    expect(Object.keys(DRAINING_SESSION_CALLS).sort()).toEqual([...ROUTES].sort());
  });

  it("reads no token exactly where the route's caller rule reads its credential from the body", () => {
    for (const name of ROUTES) {
      expect(DRAINING_SESSION_CALLS[name] === "reads_no_token", name).toBe(
        OPERATIONS[name].caller === "credential_in_body",
      );
    }
  });
});

describe("a draining session's token on each route", () => {
  it.each(ROUTES)("on %s is refused as position_draining only where the route is refused", async (name) => {
    const answer = await world.post(name, {}, { authorization: `Bearer ${worker.token}` });

    if (EXPECTED[name] === "refused") {
      expect(answer).toMatchObject({ status: 409, body: { error: { code: "position_draining" } } });
    } else {
      expect(codeOf(answer.body), JSON.stringify(answer.body)).not.toBe("position_draining");
    }
  });

  it.each(ROUTES)("on %s is no different for a session that holds its position", async (name) => {
    const answer = await world.post(name, {}, { authorization: `Bearer ${lead.token}` });

    expect(codeOf(answer.body), JSON.stringify(answer.body)).not.toBe("position_draining");
    if (OPERATIONS[name].caller === "person") {
      expect(answer).toMatchObject({ status: 403, body: { error: { code: "caller_not_allowed" } } });
    }
  });

  it("is a contact all the same when refused", async () => {
    const at = 10_000 + 60_000;

    expect(
      await world.post(
        "issue_enrolment_code",
        { commandId: "issue", topology: "build", position: lead.position },
        { authorization: `Bearer ${worker.token}`, now: at },
      ),
    ).toMatchObject({ status: 409, body: { error: { code: "position_draining" } } });
    const heard = await world.core((_core, host) =>
      host.storage.transaction(async (tx) => {
        const id = positionId(worker.position);
        if (!id.ok) throw new Error("The worker's id does not parse");
        return lastHeardFrom(tx, id.value);
      }),
    );
    expect(heard).toMatchObject({ generation: 1, at });
  });
});

describe("a draining session told to hand over (#257)", () => {
  const reads = { [DRAIN_HEADER]: DRAIN_READS };
  const ALLOWED = ROUTES.filter((name) => EXPECTED[name] === "allowed");

  it("is answered with it on every route it may call, each served, when its client reads the header", async () => {
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: "direct",
            topology: "build",
            to: { kind: "position", position: worker.position },
            kind: "direct",
            body: "Hand over what you hold.",
          },
          { authorization: `Bearer ${lead.token}` },
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");
    // A return in the worker's own mailbox, as the inbox's projector would list mail it sent that came back.
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec(
          "INSERT INTO inbox_returns (sequence, delivery_id, mailbox, message_id, recipient, sender, kind, reason, returned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            10_000,
            delivery,
            JSON.stringify(["position", worker.position]),
            sent.message,
            lead.position,
            JSON.stringify({ kind: "position", position: worker.position, generation: 1 }),
            "direct",
            "hand_over",
            10_000,
          ],
        ),
      ),
    );
    const own = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: "own",
            topology: "build",
            to: { kind: "position", position: lead.position },
            kind: "inform",
            body: "Update",
          },
          { authorization: `Bearer ${worker.token}` },
        ),
      ),
    );
    // A body each route serves, in an order that serves each, the acks after the receive: a refusal tells nothing.
    const calls: readonly (readonly [OperationName, object, string])[] = [
      ["heartbeat", {}, worker.token],
      ["issue_mailbox_token", {}, worker.token],
      ["fetch_charter", { commandId: "charter" }, worker.token],
      ["list_positions", { topology: "build", after: 0 }, worker.token],
      ["receive", { topology: "build", after: 0 }, worker.mailboxToken],
      ["fetch", { topology: "build", delivery }, worker.token],
      ["fetch_return", { topology: "build", delivery }, worker.token],
      ["list_returns", { topology: "build", after: 0 }, worker.token],
      ["list_unacked", { topology: "build", after: 0, through: 0 }, worker.token],
      ["fetch_sent", { topology: "build", message: own.message }, worker.token],
      ["list_sent", { topology: "build" }, worker.token],
      ["ack_receipt", { commandId: "receipt", topology: "build", delivery }, worker.token],
      ["ack_processing", { commandId: "processing", topology: "build", delivery, outcome: "finished" }, worker.token],
      [
        "send",
        {
          commandId: "inform",
          topology: "build",
          to: { kind: "position", position: lead.position },
          kind: "inform",
          body: "Handed over.",
        },
        worker.token,
      ],
      [
        "reply",
        {
          commandId: "reply",
          topology: "build",
          source: delivery,
          to: { kind: "session", position: lead.position, generation: 1 },
          kind: "inform",
          body: "Received.",
        },
        worker.token,
      ],
      // Last, since it ends the drain, and every call after it would be refused as retired.
      ["hand_over", { commandId: "hand-over" }, worker.token],
    ];
    expect(calls.map(([name]) => name).sort()).toEqual([...ALLOWED].sort());

    const answered: Record<string, readonly [number, string | null]> = {};
    // One after another: calls on one world are never made together.
    for (const [name, body, token] of calls) {
      const answer = await world.post(name, body, { authorization: `Bearer ${token}`, headers: reads });
      answered[name] = [answer.status, answer.headers.get(DRAIN_HEADER)];
    }

    // Every allowed route tells the session to hand over, but the hand-over itself, which ends the drain.
    expect(answered).toEqual(
      Object.fromEntries(ALLOWED.map((name) => [name, [200, name === "hand_over" ? null : DRAIN_TOLD]])),
    );
  });

  it("is not told on a refusal of a route it may call, which serves it nothing", async () => {
    const refused = await world.post(
      "fetch",
      { topology: "build", delivery: "no-such-delivery" },
      { authorization: `Bearer ${worker.token}`, headers: reads },
    );

    expect(refused.status).not.toBe(200);
    expect(ALLOWED).toContain("fetch");
    expect(refused.headers.get(DRAIN_HEADER)).toBeNull();
  });

  it("is told on an answer that serves it, a heartbeat's", async () => {
    const beat = await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, headers: reads });

    expect(beat.status).toBe(200);
    expect(beat.headers.get(DRAIN_HEADER)).toBe(DRAIN_TOLD);
  });

  it("is told no limit when its apply gave the drain none, as before #362", async () => {
    const beat = await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}`, headers: reads });

    expect(beat.headers.get(DRAIN_HEADER)).toBe(DRAIN_TOLD);
    expect([beat.headers.get(DRAIN_ENDS_BY_HEADER), beat.headers.get(DRAIN_LEFT_HEADER)]).toEqual([null, null]);
  });

  it("is told on a receive under its listener's mailbox token", async () => {
    const issued = await world.post("issue_mailbox_token", {}, { authorization: `Bearer ${worker.token}` });
    const token = z.object({ text: z.string() }).loose().parse(resultOf(issued)).text;

    const received = await world.post(
      "receive",
      { topology: "build", after: 0 },
      { authorization: `Bearer ${token}`, headers: reads },
    );

    expect(received.status).toBe(200);
    expect(received.headers.get(DRAIN_HEADER)).toBe(DRAIN_TOLD);
  });

  it("is served as before, with no header, when its client does not say it reads it", async () => {
    const plain = await world.post("heartbeat", {}, { authorization: `Bearer ${worker.token}` });
    const otherValue = await world.post(
      "heartbeat",
      {},
      {
        authorization: `Bearer ${worker.token}`,
        headers: { [DRAIN_HEADER]: "Reads" },
      },
    );

    expect([plain.status, otherValue.status]).toEqual([200, 200]);
    expect([plain.headers.get(DRAIN_HEADER), otherValue.headers.get(DRAIN_HEADER)]).toEqual([null, null]);
  });

  it("is never told to a session that holds its position, though its client reads the header", async () => {
    const beat = await world.post("heartbeat", {}, { authorization: `Bearer ${lead.token}`, headers: reads });

    expect(beat.status).toBe(200);
    expect(beat.headers.get(DRAIN_HEADER)).toBeNull();
  });

  it("is not told on a refusal of a route the drain does not allow", async () => {
    const refused = await world.post("bind_role", {}, { authorization: `Bearer ${worker.token}`, headers: reads });

    expect(refused).toMatchObject({ status: 409, body: { error: { code: "position_draining" } } });
    expect(refused.headers.get(DRAIN_HEADER)).toBeNull();
  });
});

describe("a draining session handing over", () => {
  const asWorker = () => ({ authorization: `Bearer ${worker.token}` });

  it("sends its heartbeat, renews its listener's token and fetches its charter", async () => {
    expect(await world.post("heartbeat", {}, asWorker())).toMatchObject({ status: 200 });
    expect(await world.post("issue_mailbox_token", {}, asWorker())).toMatchObject({ status: 200 });
    expect(await world.post("fetch_charter", { commandId: "charter" }, asWorker())).toMatchObject({ status: 200 });
  });

  it("lists the positions it may inform", async () => {
    const answer = await world.post("list_positions", { topology: "build", after: 0 }, asWorker());
    expect(answer.status).toBe(200);
    const listed = z
      .object({ positions: z.array(z.object({ id: z.string(), addressing: z.string().optional() }).loose()) })
      .loose()
      .parse(resultOf(answer));
    expect(listed.positions.map(({ id, addressing }) => ({ id, addressing }))).toEqual([
      { id: lead.position, addressing: "message" },
    ]);
  });

  it("receives, reads and acks mail its supervisor sent it, and informs its supervisor", async () => {
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: "direct",
            topology: "build",
            to: { kind: "position", position: worker.position },
            kind: "direct",
            body: "Hand over what you hold.",
          },
          { authorization: `Bearer ${lead.token}` },
        ),
      ),
    );
    const [delivery] = sent.deliveries;
    if (delivery === undefined) throw new Error("The send made no delivery");

    expect(await world.post("receive", { topology: "build", after: 0 }, asWorker())).toMatchObject({ status: 200 });
    expect(
      await world.post("receive", { topology: "build", after: 0 }, { authorization: `Bearer ${worker.mailboxToken}` }),
    ).toMatchObject({ status: 200 });
    expect(await world.post("fetch", { topology: "build", delivery }, asWorker())).toMatchObject({ status: 200 });
    expect(
      await world.post("ack_receipt", { commandId: "receipt", topology: "build", delivery }, asWorker()),
    ).toMatchObject({ status: 200 });
    expect(
      await world.post(
        "ack_processing",
        { commandId: "processing", topology: "build", delivery, outcome: "finished" },
        asWorker(),
      ),
    ).toMatchObject({ status: 200 });
    expect(
      await world.post(
        "send",
        {
          commandId: "inform",
          topology: "build",
          to: { kind: "position", position: lead.position },
          kind: "inform",
          body: "Handed over.",
        },
        asWorker(),
      ),
    ).toMatchObject({ status: 200 });
  });
});

describe("an owner applying the worker's key back while its position drains (#257)", () => {
  // Version 2 retired the worker's key from the topology and left its
  // position draining; the document of version 1 brings the key back.
  const ADA = { person: "ada-credential" } as const;
  const BOTH = {
    topology: "build",
    teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } },
  };
  const REFUSED = {
    code: "topology_reapply_not_supported",
    detail: { change: "position_added", key: "payments/worker", heldBy: "drain" },
  };

  it("is refused, naming the drain, and appends nothing", async () => {
    const before = await world.log();
    const answer = await world.post(
      "apply_topology",
      { commandId: "back", topology: "build", baseVersion: 2, document: BOTH },
      ADA,
    );
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: REFUSED });
    expect(await world.log()).toEqual(before);
  });

  /** The outcomes stored for applies, as `handle` keeps them, oldest first. */
  async function applyOutcomes(): Promise<readonly unknown[]> {
    const rows = await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.query("SELECT outcome FROM command_outcomes WHERE command_name = 'ApplyTopology' ORDER BY rowid", []),
      ),
    );
    return rows.map(({ outcome }) => outcome);
  }

  it("is stored under its command id, so the same id gets the stored refusal back however often it is sent", async () => {
    // No drain ends here, so a refusal judged afresh would read the same:
    // the outcome's row shows the first post stored it and the second
    // stored nothing more.
    const stored = await applyOutcomes();
    const body = { commandId: "back", topology: "build", baseVersion: 2, document: BOTH };
    expect((await world.post("apply_topology", body, ADA)).body).toEqual({ error: REFUSED });
    const refused = await applyOutcomes();
    expect(refused.slice(0, stored.length)).toEqual(stored);
    expect(refused.slice(stored.length)).toEqual([expect.stringContaining('"heldBy":"drain"')]);

    expect((await world.post("apply_topology", body, ADA)).body).toEqual({ error: REFUSED });
    expect(await applyOutcomes()).toEqual(refused);
  });

  it("is refused for the drain, and stored, when the same document also removes a key holding mail", async () => {
    // Version 3 adds a reviewer, which the lead mails and no session takes;
    // version 4's document brings the worker back and removes the reviewer.
    // Keys added come first, so the drain is refused before the mail: the
    // look, which refuses mail alone and stores nothing, must meet the drain
    // first and leave the decision to store its refusal.
    const reviewer = { payments: { lead: { role: "lead" }, reviewer: { role: "worker" } } };
    const added = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          {
            commandId: "reviewer",
            topology: "build",
            baseVersion: 2,
            document: { topology: "build", teams: reviewer },
          },
          ADA,
        ),
      ),
    );
    const position = added.positions.find(({ key }) => key === "payments/reviewer")?.id;
    if (position === undefined) throw new Error("The apply made no reviewer");
    expect(
      await world.post(
        "send",
        {
          commandId: "to-reviewer",
          topology: "build",
          to: { kind: "position", position },
          kind: "direct",
          body: "Review this.",
        },
        { authorization: `Bearer ${lead.token}` },
      ),
    ).toMatchObject({ status: 200 });
    const stored = await applyOutcomes();
    const before = await world.log();

    const answer = await world.post(
      "apply_topology",
      { commandId: "back-and-away", topology: "build", baseVersion: 3, document: BOTH },
      ADA,
    );

    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: REFUSED });
    expect(await world.log()).toEqual(before);
    expect((await applyOutcomes()).slice(stored.length)).toEqual([expect.stringContaining('"heldBy":"drain"')]);
  });

  it("is marked refused in a plan, by the rule the apply refuses by", async () => {
    const answer = await world.post("plan_topology", { topology: "build", document: BOTH }, ADA);
    const planned = z
      .object({ changes: z.array(z.object({ change: z.string(), key: z.string().optional(), mark: z.string() })) })
      .parse(resultOf(answer));
    expect(planned.changes.filter(({ change }) => change === "position_added")).toEqual([
      { change: "position_added", key: "payments/worker", mark: "refused" },
    ]);
  });
});
