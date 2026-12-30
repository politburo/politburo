import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type HttpWorld,
  httpWorld,
  type PostOptions,
  resultOf,
} from "../../test-support/http/http-world.ts";
import {
  appliedTopologyAnswer,
  fetchedCharterAnswer,
  issuedEnrolmentCodeAnswer,
  reportedInAnswer,
} from "./http-operations.ts";

// Given a topology whose worker has reported in over HTTP, when the worker's
// session asks for its charter, then the answer, the log and what a retry or
// another caller is told.

let world: HttpWorld;
beforeEach(() => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const TEAM = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

type Session = { readonly token: string; readonly mailboxToken: string; readonly charter: unknown };

async function applied(): Promise<string> {
  const answer = appliedTopologyAnswer.parse(
    resultOf(
      await world.post(
        "apply_topology",
        { commandId: "apply", topology: "build", baseVersion: 0, document: TEAM },
        ADA,
      ),
    ),
  );
  const worker = answer.positions.find((position) => position.key === "payments/worker");
  if (worker === undefined) throw new Error("No worker");
  return worker.id;
}

async function reportIn(position: string, name: string): Promise<Session> {
  const issued = issuedEnrolmentCodeAnswer.parse(
    resultOf(
      await world.post("issue_enrolment_code", { commandId: `issue-${name}`, topology: "build", position }, ADA),
    ),
  );
  const reported = reportedInAnswer.parse(
    resultOf(await world.post("report_in", { commandId: `report-${name}`, code: issued.code }, { now: 10_000 })),
  );
  return { token: reported.token, mailboxToken: reported.mailboxToken.text, charter: reported.charters };
}

const as = (token: string): PostOptions => ({ authorization: `Bearer ${token}` });

function fetchCharter(from: PostOptions, commandId = "charter"): Promise<Answer> {
  return world.post("fetch_charter", { commandId }, from);
}

function refusal(answer: Answer): { readonly status: number; readonly error: unknown } {
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("error" in body)) {
    throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return { status: answer.status, error: body.error };
}

describe("fetch_charter", () => {
  it("hands the session the charter report-in gave it, at version 1, and records the handover", async () => {
    const session = await reportIn(await applied(), "worker-1");

    const fetched = fetchedCharterAnswer.parse(resultOf(await fetchCharter(as(session.token))));

    expect(fetched).toEqual({ version: 1, charters: session.charter });
    const handedOver = (await world.log()).filter((event) => event.type === "CharterHandedOver");
    expect(handedOver.map((event) => event.payload)).toEqual([{ generation: 1, charterVersion: 1 }]);
  });

  it("gives only an asking client the original handover sequence, including on replay", async () => {
    const session = await reportIn(await applied(), "worker-1");
    const caller = as(session.token);
    const asking = { ...caller, headers: { "politburo-handover": "reads" } };
    const first = resultOf(await fetchCharter(asking));
    const second = resultOf(await fetchCharter(asking, "another"));
    const places = (await world.log())
      .filter((event) => event.type === "CharterHandedOver")
      .map((event) => event.sequence);
    expect(places).toHaveLength(2);
    expect(first).toEqual({ version: 1, charters: session.charter, handoverSequence: places[0] });
    expect(second).toEqual({ version: 1, charters: session.charter, handoverSequence: places[1] });
    expect(resultOf(await fetchCharter(asking))).toEqual(first);
    expect(resultOf(await fetchCharter(caller))).toEqual({ version: 1, charters: session.charter });
  });

  it("gives the same answer on a retry under the same command id, and records one handover", async () => {
    const session = await reportIn(await applied(), "worker-1");
    const first = await fetchCharter(as(session.token));

    const again = await fetchCharter(as(session.token));

    expect(again).toEqual(first);
    expect((await world.log()).filter((event) => event.type === "CharterHandedOver")).toHaveLength(1);
  });

  it("keeps one session's command id apart from a later session's", async () => {
    const position = await applied();
    const first = await reportIn(position, "worker-1");
    expect(resultOf(await fetchCharter(as(first.token)))).toBeDefined();
    const second = await reportIn(position, "worker-2");

    const fetched = await fetchCharter(as(second.token));

    expect(fetchedCharterAnswer.parse(resultOf(fetched)).version).toBe(1);
    const handedOver = (await world.log()).filter((event) => event.type === "CharterHandedOver");
    expect(handedOver.map((event) => event.payload.generation)).toEqual([1, 2]);
  });

  it("tells an earlier session to stop, with session_replaced, and records nothing", async () => {
    const position = await applied();
    const first = await reportIn(position, "worker-1");
    await reportIn(position, "worker-2");
    const before = await world.log();

    expect(refusal(await fetchCharter(as(first.token)))).toEqual({
      status: 401,
      error: { code: "session_replaced", stop: true },
    });
    expect(await world.log()).toEqual(before);
  });

  it("refuses a token that does not check as session_token_invalid, and records nothing", async () => {
    const session = await reportIn(await applied(), "worker-1");
    const before = await world.log();

    expect(refusal(await fetchCharter(as(`${session.token.slice(0, -1)}x`)))).toEqual({
      status: 401,
      error: { code: "session_token_invalid" },
    });
    expect(refusal(await fetchCharter(as(session.mailboxToken)))).toEqual({
      status: 401,
      error: { code: "session_token_invalid" },
    });
    expect(await world.log()).toEqual(before);
  });

  it("refuses a person, who holds no session, as forbidden", async () => {
    await applied();

    expect(refusal(await fetchCharter(ADA))).toEqual({ status: 403, error: { code: "caller_not_allowed" } });
  });
});
