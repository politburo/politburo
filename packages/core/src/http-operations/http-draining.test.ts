import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import type { DrainingSessionCall } from "../http-caller/http-caller.ts";
import { lastHeardFrom } from "../last-heard/last-heard.ts";
import { positionId } from "../position-id/position-id.ts";
import { DRAINING_SESSION_CALLS, OPERATIONS, type OperationName, sentAnswer } from "./http-operations.ts";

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
  plan_topology: "refused",
  issue_enrolment_code: "refused",
  issue_role_invite: "refused",
  report_in: "reads_no_token",
  bind_role: "refused",
  unbind_role: "refused",
  send: "allowed",
  receive: "allowed",
  fetch: "allowed",
  ack_receipt: "allowed",
  ack_processing: "allowed",
  issue_mailbox_token: "allowed",
  heartbeat: "allowed",
  fetch_charter: "allowed",
  list_positions: "allowed",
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

  it("is stored under its command id, so the same id gets the refusal back however often it is sent", async () => {
    const body = { commandId: "back", topology: "build", baseVersion: 2, document: BOTH };
    await world.post("apply_topology", body, ADA);
    expect((await world.post("apply_topology", body, ADA)).body).toEqual({ error: REFUSED });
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
