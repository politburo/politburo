import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HttpWorld, httpWorld, type PostOptions, resultOf } from "../../test-support/http/http-world.ts";
import {
  ackedAnswer,
  appliedTopologyAnswer,
  fetchedAnswer,
  issuedEnrolmentCodeAnswer,
  RECEIVE_WAIT_MAX,
  receivedAnswer,
  reportedInAnswer,
  sentAnswer,
} from "./http-operations.ts";

// One run of the minimum version end to end, over HTTP alone, against the
// fake host: every step is a request through `serveHttp`, and nothing is set
// up by reaching into the core. The log is read only to check what the run
// recorded.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const BODY = "Ship the release notes by noon.";
const as = (token: string): PostOptions => ({ authorization: `Bearer ${token}` });

describe("one run over HTTP", () => {
  it("applies, enrols two sessions, delivers a directive to a waiting receive, acks it, and stops a replaced session", async () => {
    // An owner applies a topology.
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await world.post(
          "apply_topology",
          { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
          ADA,
        ),
      ),
    );
    const positionOf = (key: string): string => {
      const found = applied.positions.find((position) => position.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
    const [leadPosition, workerPosition] = [positionOf("payments/lead"), positionOf("payments/worker")];

    // The owner issues two enrolment codes, and two sessions report in with them.
    const issue = async (position: string, commandId: string): Promise<string> =>
      issuedEnrolmentCodeAnswer.parse(
        resultOf(await world.post("issue_enrolment_code", { commandId, topology: "build", position }, ADA)),
      ).code;
    const reportIn = async (code: string, commandId: string) =>
      reportedInAnswer.parse(resultOf(await world.post("report_in", { commandId, code })));
    const leadCode = await issue(leadPosition, "issue-lead");
    const workerCode = await issue(workerPosition, "issue-worker");
    const lead = await reportIn(leadCode, "report-lead");
    const worker = await reportIn(workerCode, "report-worker");
    expect([lead.position, lead.generation, worker.position, worker.generation]).toEqual([
      leadPosition,
      1,
      workerPosition,
      1,
    ]);

    // The worker's listener receives while waiting, from the cursor report-in gave it.
    let asked = 0;
    const held = world.receiveHeld(
      { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX },
      {
        ...as(worker.mailboxToken.text),
        limit: () => new Promise(() => {}),
        answered: (ask) => {
          asked = ask;
        },
      },
    );
    // The host holds it: the first ask named the position, the second, with the hold taken, found nothing.
    await expect.poll(() => asked).toBe(2);

    // The lead sends to the worker, and its notice answers the held receive.
    const sent = sentAnswer.parse(
      resultOf(
        await world.post(
          "send",
          {
            commandId: "send",
            topology: "build",
            to: { kind: "position", position: workerPosition },
            kind: "direct",
            body: BODY,
          },
          as(lead.token),
        ),
      ),
    );
    const received = receivedAnswer.parse(resultOf(await held));
    expect(asked).toBe(3);
    expect(received.notices).toEqual([
      { delivery: sent.deliveries[0], message: sent.message, cursor: expect.any(Number) },
    ]);
    const delivery = received.notices[0]?.delivery;

    // The worker fetches the message, acks its receipt and then its processing.
    expect(
      fetchedAnswer.parse(resultOf(await world.post("fetch", { topology: "build", delivery }, as(worker.token)))),
    ).toMatchObject({
      kind: "direct",
      sender: { kind: "position", position: leadPosition, generation: 1 },
      stamp: { actedAs: "position", membership: { role: "lead", team: "payments" }, grantKind: "direct" },
      body: BODY,
    });
    const ack = (operation: string, body: object) =>
      world.post(operation, { topology: "build", delivery, ...body }, as(worker.token));
    expect(ackedAnswer.parse(resultOf(await ack("ack_receipt", { commandId: "receipt" })))).toEqual({});
    expect(
      ackedAnswer.parse(resultOf(await ack("ack_processing", { commandId: "processing", outcome: "finished" }))),
    ).toEqual({});

    // A session reports in again for the lead's position, with a third code, since a code is used once.
    const again = await reportIn(await issue(leadPosition, "issue-lead-again"), "report-lead-again");
    expect([again.position, again.generation]).toEqual([leadPosition, 2]);

    // The first lead session's next call tells it to stop.
    const late = await world.post("receive", { topology: "build", after: 0 }, as(lead.token));
    expect({ status: late.status, body: late.body }).toEqual({
      status: 401,
      body: { error: { code: "session_replaced", stop: true } },
    });

    // The log holds the run, in order, the delivery's life included.
    const types = (await world.log()).map((event) => event.type);
    expect(types.filter((type) => type !== "PositionCreated" && type !== "RoleBound")).toEqual([
      "TopologyApplied",
      "EnrolmentCodeIssued",
      "EnrolmentCodeIssued",
      "EnrolmentCodeRedeemed",
      "SessionBound",
      "EnrolmentCodeRedeemed",
      "SessionBound",
      "MessageStored",
      "DeliveryCreated",
      // The receive hands the directive over; the fetch after it, by the same session, adds no fact (#417).
      "DeliveryHandedOver",
      "ReceiptAcked",
      "ProcessingAcked",
      "EnrolmentCodeIssued",
      "EnrolmentCodeRedeemed",
      "SessionBound",
    ]);
  }, 30_000);
});
