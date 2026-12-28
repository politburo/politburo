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
// workspace afresh. The listener's receive is held by the object and
// answered by the send. The log and the tables are read only to check what
// the run left behind, and the holds only to know when to send.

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

/** Where a request goes and who sends it: the whole `Authorization` header, or none. */
type Sender = { readonly workspace: string; readonly authorization?: string };

const AS_OWNER = `Owner ${OWNER_TOKEN}`;

/** Sends `body` to an operation of the sender's workspace, as JSON, with the sender's credential. */
async function post(sender: Sender, request: { readonly operation: string; readonly body: unknown }): Promise<Answer> {
  const { workspace, authorization } = sender;
  const { operation, body } = request;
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

/** Settles once the workspace's object holds `count` receives, polled from the test's own timers. */
async function held(workspace: string, count: number): Promise<void> {
  for (;;) {
    if ((await inWorkspace(workspace, async ({ holds }) => holds.open())) === count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
    // A sender in the run's workspace: the owner, a session or listener by its token, or nobody.
    const by =
      (authorization?: string) =>
      (operation: string, body: unknown): Promise<Answer> =>
        post({ workspace: WORKSPACE, ...(authorization === undefined ? {} : { authorization }) }, { operation, body });
    const owner = by(AS_OWNER);
    const nobody = by();
    const bearing = (token: string) => by(`Bearer ${token}`);
    const evict = (): Promise<void> => evictDurableObject(env.WORKSPACE.getByName(WORKSPACE));

    // The owner applies a topology.
    const applied = appliedTopologyAnswer.parse(
      resultOf(
        await owner("apply_topology", { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM }),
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
        resultOf(await owner("issue_enrolment_code", { commandId, topology: "build", position })),
      ).code;
    const reportIn = async (code: string, commandId: string) =>
      reportedInAnswer.parse(resultOf(await nobody("report_in", { commandId, code })));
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

    // The worker's listener asks to wait, and is held by the object.
    const listen = { topology: "build", after: worker.mail.next, wait: RECEIVE_WAIT_MAX };
    const listening = bearing(worker.mailboxToken.text)("receive", listen);
    await held(WORKSPACE, 1);

    // The lead sends to the worker from another connection, and the held receive answers with it.
    const sent = sentAnswer.parse(
      resultOf(
        await bearing(lead.token)("send", {
          commandId: "send",
          topology: "build",
          to: { kind: "position", position: workerPosition },
          kind: "direct",
          body: BODY,
        }),
      ),
    );
    const received = receivedAnswer.parse(resultOf(await listening));
    expect(received.notices).toEqual([
      { delivery: sent.deliveries[0], message: sent.message, cursor: expect.any(Number) },
    ]);
    const delivery = received.notices[0]?.delivery;
    await evict();

    // The worker fetches the message, acks its receipt and then its processing.
    expect(
      fetchedAnswer.parse(resultOf(await bearing(worker.token)("fetch", { topology: "build", delivery }))),
    ).toMatchObject({
      kind: "direct",
      sender: { kind: "position", position: leadPosition, generation: 1 },
      body: BODY,
    });
    const ack = (operation: string, body: object) =>
      bearing(worker.token)(operation, { topology: "build", delivery, ...body });
    expect(ackedAnswer.parse(resultOf(await ack("ack_receipt", { commandId: "receipt" })))).toEqual({});
    expect(
      ackedAnswer.parse(resultOf(await ack("ack_processing", { commandId: "processing", outcome: "finished" }))),
    ).toEqual({});

    // A session reports in again for the lead's position, with a third code, since a code is used once.
    const again = await reportIn(await issue(leadPosition, "issue-lead-again"), "report-lead-again");
    expect([again.position, again.generation]).toEqual([leadPosition, 2]);

    // The first lead session's next call tells it to stop.
    expect(await bearing(lead.token)("receive", { topology: "build", after: 0 })).toEqual({
      status: 401,
      body: { error: { code: "session_replaced", stop: true } },
    });

    // A session token of this workspace is refused in another, where the owner applied a topology.
    const elsewhere = "run-elsewhere";
    await post(
      { workspace: elsewhere, authorization: AS_OWNER },
      { operation: "apply_topology", body: { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM } },
    );
    const refused = await post(
      { workspace: elsewhere, authorization: `Bearer ${worker.token}` },
      { operation: "receive", body: { topology: "build", after: 0 } },
    );
    expect(refused).toEqual({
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
      // The receive hands the directive over; the fetch after it, by the same session, adds no fact (#417).
      "DeliveryHandedOver",
      "ReceiptAcked",
      "ProcessingAcked",
      "EnrolmentCodeIssued",
      "EnrolmentCodeRedeemed",
      "SessionBound",
    ]);

    // No part of the owner token, the deployment secret or the derived key is stored or logged.
    // Bytes are read as UTF-8 text, so a secret kept in a BLOB column is found too.
    const strings = (await everyValue(WORKSPACE)).flatMap((value) =>
      typeof value === "string" ? [value] : value instanceof Uint8Array ? [new TextDecoder().decode(value)] : [],
    );
    // The search can find what it looks for: a position's id, the owner's person id and the body, kept as bytes.
    expect(strings.some((value) => value.includes(leadPosition))).toBe(true);
    expect(strings.some((value) => value.includes(BODY))).toBe(true);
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
