import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  ackedAnswer,
  appliedTopologyAnswer,
  fetchedAnswer,
  issuedEnrolmentCodeAnswer,
  RECEIVE_WAIT_MAX,
  readLog,
  receivedAnswer,
  reportedInAnswer,
  type SqlValue,
  type StoredEvent,
  sentAnswer,
} from "@politburo/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceObject } from "../workspace-object/workspace-object.ts";

// One run of the minimum version end to end through the Worker, in the
// Workers runtime against a real Durable Object: every step is a request to
// the Worker's default export, and nothing is set up by reaching into the
// object. The object is evicted along the way, so each request opens the
// workspace afresh. Receive does not wait yet: an empty receive that asks to
// wait is answered at once, and the run receives again after the send.
// The log and the tables are read only to check what the run left behind.

const ORIGIN = "https://politburo.invalid";
const WORKSPACE = "run";
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };
const BODY = "Ship the release notes by noon.";

type Answer = { readonly status: number; readonly body: unknown };

function setting(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`The test configuration sets ${name}`);
  return value;
}

const OWNER_TOKEN = setting(env.OWNER_TOKEN, "OWNER_TOKEN");
const DEPLOYMENT_SECRET = setting(env.DEPLOYMENT_SECRET, "DEPLOYMENT_SECRET");
const AS_OWNER = `Owner ${OWNER_TOKEN}`;
const as = (token: string): string => `Bearer ${token}`;

async function post(workspace: string, operation: string, body: unknown, authorization?: string): Promise<Answer> {
  const response = await exports.default.fetch(
    new Request(`${ORIGIN}/w/${workspace}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

function resultOf(answer: Answer): unknown {
  const body = answer.body;
  if (answer.status !== 200 || typeof body !== "object" || body === null || !("result" in body)) {
    throw new Error(`Expected a result, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return body.result;
}

function inWorkspace<T>(workspace: string, read: (instance: WorkspaceObject) => Promise<T>): Promise<T> {
  return runInDurableObject(env.WORKSPACE.getByName(workspace), read);
}

function log(workspace: string): Promise<readonly StoredEvent[]> {
  return inWorkspace(workspace, ({ storage }) =>
    storage.transaction(async (tx) => {
      const all: StoredEvent[] = [];
      for (;;) {
        const page = await readLog(tx, { after: all.at(-1)?.sequence ?? 0, limit: 100 });
        if (page.length === 0) return all;
        all.push(...page);
      }
    }),
  );
}

// Every value in every table the object's SQL can read, as a copy of its
// database would hold them. The platform's own tables, named `_cf_` (the
// object's key-value storage, where wake keeps its time), are listed once
// used but refused to SQL, so they are left out.
function everyValue(workspace: string): Promise<readonly SqlValue[]> {
  return inWorkspace(workspace, ({ storage }) =>
    storage.transaction(async (tx) => {
      const tables = await tx.query(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
        [],
      );
      const values: SqlValue[] = [];
      for (const { name } of tables) {
        if (typeof name !== "string") throw new Error("A table without a name");
        for (const row of await tx.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`, [])) {
          values.push(...Object.values(row));
        }
      }
      return values;
    }),
  );
}

// The workspace's credential key, computed here on its own from the decision's words.
async function credentialKeyOf(workspace: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(DEPLOYMENT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const code = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(workspace)));
  return [...code].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

afterEach(() => vi.restoreAllMocks());

describe("one run through the Worker", () => {
  it("applies, enrols two sessions, delivers a directive, acks it, and stops a replaced session", async () => {
    const logged = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method));
    const call = (operation: string, body: unknown, authorization?: string): Promise<Answer> =>
      post(WORKSPACE, operation, body, authorization);
    const evict = (): Promise<void> => evictDurableObject(env.WORKSPACE.getByName(WORKSPACE));

    // The owner applies a topology.
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await call(
          "apply_topology",
          { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
          AS_OWNER,
        ),
      ),
    );
    const positionOf = (key: string): string => {
      const found = applied.positions.find((position) => position.key === key);
      if (found === undefined) throw new Error(`No position ${key}`);
      return found.id;
    };
    const [leadPosition, workerPosition] = [positionOf("payments/lead"), positionOf("payments/worker")];
    await evict();

    // The owner issues two enrolment codes, and two sessions report in with them.
    const issue = async (position: string, commandId: string): Promise<string> =>
      issuedEnrolmentCodeAnswer.parse(
        resultOf(await call("issue_enrolment_code", { commandId, topology: "build", position }, AS_OWNER)),
      ).code;
    const reportIn = async (code: string, commandId: string) =>
      reportedInAnswer.parse(resultOf(await call("report_in", { commandId, code })));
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
    await evict();

    // The worker's listener asks to wait and is answered at once, with nothing: the Worker holds no wait yet.
    const listen = { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX };
    const empty = receivedAnswer.parse(resultOf(await call("receive", listen, as(worker.mailboxToken.text))));
    expect(empty.notices).toEqual([]);

    // The lead sends to the worker, and the listener's next receive finds it.
    const sent = sentAnswer.parse(
      resultOf(
        await call(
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
    const received = receivedAnswer.parse(resultOf(await call("receive", listen, as(worker.mailboxToken.text))));
    expect(received.notices).toEqual([
      { delivery: sent.deliveries[0], message: sent.message, cursor: expect.any(Number) },
    ]);
    const delivery = received.notices[0]?.delivery;
    await evict();

    // The worker fetches the message, acks its receipt and then its processing.
    expect(
      fetchedAnswer.parse(resultOf(await call("fetch", { topology: "build", delivery }, as(worker.token)))),
    ).toMatchObject({
      kind: "direct",
      sender: { kind: "position", position: leadPosition, generation: 1 },
      body: BODY,
    });
    const ack = (operation: string, body: object) =>
      call(operation, { topology: "build", delivery, ...body }, as(worker.token));
    expect(ackedAnswer.parse(resultOf(await ack("ack_receipt", { commandId: "receipt" })))).toEqual({});
    expect(
      ackedAnswer.parse(resultOf(await ack("ack_processing", { commandId: "processing", outcome: "finished" }))),
    ).toEqual({});

    // A session reports in again for the lead's position, with a third code, since a code is used once.
    const again = await reportIn(await issue(leadPosition, "issue-lead-again"), "report-lead-again");
    expect([again.position, again.generation]).toEqual([leadPosition, 2]);

    // The first lead session's next call tells it to stop.
    expect(await call("receive", { topology: "build", after: 0 }, as(lead.token))).toEqual({
      status: 401,
      body: { error: { code: "session_replaced", stop: true } },
    });

    // A session token of this workspace is refused in another.
    expect(await post("run-elsewhere", "receive", { topology: "build", after: 0 }, as(worker.token))).toEqual({
      status: 401,
      body: { error: { code: "session_token_invalid" } },
    });

    // The log holds the run, in order, the delivery's life included.
    const types = (await log(WORKSPACE)).map((event) => event.type);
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
      "DeliveryHandedOver",
      "DeliveryHandedOver",
      "ReceiptAcked",
      "ProcessingAcked",
      "EnrolmentCodeIssued",
      "EnrolmentCodeRedeemed",
      "SessionBound",
    ]);

    // No part of the owner token, the deployment secret or the derived key is stored or logged.
    const values = await everyValue(WORKSPACE);
    const strings = values.filter((value) => typeof value === "string");
    // The search can find what it looks for: the owner's person id and a position's id are stored.
    expect(strings.some((value) => value.includes(leadPosition))).toBe(true);
    expect(strings.some((value) => value.includes(setting(env.OWNER_PERSON_ID, "OWNER_PERSON_ID")))).toBe(true);
    const printed = JSON.stringify(logged.map((spy) => spy.mock.calls));
    for (const secret of [OWNER_TOKEN, DEPLOYMENT_SECRET, await credentialKeyOf(WORKSPACE)]) {
      for (const part of [secret, secret.slice(0, 16), secret.slice(-16)]) {
        expect(strings.filter((value) => value.includes(part))).toEqual([]);
        expect(printed).not.toContain(part);
      }
    }
  }, 30_000);
});
