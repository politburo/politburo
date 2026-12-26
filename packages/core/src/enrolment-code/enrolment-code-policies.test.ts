import { describe, expect, it } from "vitest";
import { at, command, made } from "../../test-support/topology/topology-world.ts";
import type { StoredEvent } from "../event/event.ts";
import type { ModelLoader } from "../handler/handler.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import type { EnrolmentCodeIssued } from "./enrolment-code.ts";
import { bindSession } from "./enrolment-code-policies.ts";

// The policy on its own, for what report-in through `handle` cannot reach: an
// event of the code's that leads to nothing. Only report-in names the policy,
// and its decision appends a redemption alone, so an issue never comes to it
// that way; the policy still answers for every event of its source model.

const NO_LOADS: ModelLoader = {
  load: () => {
    throw new Error("The policy loaded a model for an event that leads to nothing");
  },
  readIndex: () => {
    throw new Error("The policy read an index");
  },
};

const ISSUED: StoredEvent<EnrolmentCodeIssued> = {
  type: "EnrolmentCodeIssued",
  v: 1,
  stream: { kind: "enrolment-code", id: "code-1" },
  streamVersion: 1,
  sequence: 2,
  assertedBy: { kind: "person", id: "ada" },
  occurredAt: made(instant(800)),
  recordedAt: made(instant(800)),
  commandId: command("issue"),
  payload: {
    position: made(positionId("position-1")),
    expiresAt: made(instant(800 + 3_600_000)),
    issuedBy: { kind: "person", id: "ada" },
  },
};

describe("the BindSession policy on an issued code", () => {
  it("declares no streams and decides no events, loading nothing", async () => {
    expect(bindSession.streams(ISSUED)).toEqual({ reads: [], writes: [] });
    expect(await bindSession.decide(NO_LOADS, ISSUED, at(900))).toEqual({ ok: true, value: [] });
  });
});
