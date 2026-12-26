import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainingWorker, type ReportedSession } from "../../test-support/http/draining-session.ts";
import { type HttpWorld, httpWorld } from "../../test-support/http/http-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { positionId } from "../position-id/position-id.ts";
import { topologyName } from "../topology-document/topology-names.ts";

// Given a worker whose position drains after an apply retired its key, and a
// lead that holds its position, when the worker declares its hand-over or an
// owner ends the drain, then the position retires at the version whose apply
// began the drain, and the worker's tokens stop by that state at their next
// call, as `session_position_retired` (#258).

let world: HttpWorld;
let lead: ReportedSession;
let worker: ReportedSession;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
  ({ lead, worker } = await drainingWorker(world));
});
afterEach(() => world.dispose());

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;
const RETIRED = { status: 409, body: { error: { code: "session_position_retired", stop: true } } };

const asSession = (session: ReportedSession) => ({ authorization: `Bearer ${session.token}` });
const asListener = (session: ReportedSession) => ({ authorization: `Bearer ${session.mailboxToken}` });

// The operations without the boundary, for what the token's check or the
// command id's scope stops before the operation at the boundary: a drain that
// ends between the token's check and the command, a binding between them, and
// a command id that comes again from another person.
function handOverDirect(session: { readonly position: string; readonly generation: number }, id: string) {
  return world.core((core, host, context) =>
    core.handOver(host, {
      command: { commandId: command(id), position: made(positionId(session.position)), generation: session.generation },
      context,
    }),
  );
}

function endDrainDirect(position: string, person: string, id: string) {
  return world.core((core, host, context) =>
    core.endDrain(host, {
      command: {
        commandId: command(id),
        topology: made(topologyName("build")),
        position: made(positionId(position)),
        endedBy: { kind: "person", id: person },
      },
      context,
    }),
  );
}

async function statusOf(position: string): Promise<string> {
  return world.core((core, host) =>
    host.storage.transaction(async (tx) => {
      const id = positionId(position);
      if (!id.ok) throw new Error("A position id that does not parse");
      return (await core.load(tx, core.Position, id.value)).model.state.status;
    }),
  );
}

describe("a draining session's hand-over", () => {
  it("retires its position at the version whose apply began the drain", async () => {
    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject({
      status: 200,
      body: { result: { retiredIn: 2 } },
    });
    expect(await statusOf(worker.position)).toBe("retired");
  });

  it("stops both its tokens by that state at their next call", async () => {
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    expect(await world.post("heartbeat", {}, asSession(worker))).toMatchObject(RETIRED);
    expect(await world.post("fetch_charter", { commandId: "charter" }, asSession(worker))).toMatchObject(RETIRED);
    expect(await world.post("receive", { topology: "build", after: 0 }, asListener(worker))).toMatchObject(RETIRED);
  });

  it("run again after its answer was lost, meets the stop, which its client reads as done", async () => {
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject(RETIRED);
    expect(await statusOf(worker.position)).toBe("retired");
  });

  it("is refused to a session that holds its position, which has nothing to hand over", async () => {
    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(lead))).toMatchObject({
      status: 409,
      body: { error: { code: "position_not_draining" } },
    });
    expect(await statusOf(lead.position)).toBe("bound");
  });

  it("whose drain an owner ended after its token was checked, is told it is retired", async () => {
    await world.post("end_drain", { commandId: "end", topology: "build", position: worker.position }, ADA);

    expect(await handOverDirect({ position: worker.position, generation: 1 }, "hand-over")).toEqual({
      ok: false,
      error: { code: "session_position_retired" },
    });
  });

  it("by a session that a binding made since its token was checked is not the one draining, is refused", async () => {
    expect(await handOverDirect({ position: worker.position, generation: 2 }, "hand-over")).toEqual({
      ok: false,
      error: { code: "hand_over_session_not_current" },
    });
    expect(await statusOf(worker.position)).toBe("draining");
  });

  it("is refused to a person, who holds no position", async () => {
    expect(await world.post("hand_over", { commandId: "hand-over" }, ADA)).toMatchObject({
      status: 403,
      body: { error: { code: "caller_not_allowed" } },
    });
  });

  it("leaves a report-in run again served while the position drains, and refuses it with the stop once handed over", async () => {
    expect(await world.post("report_in", worker.reportIn)).toMatchObject({ status: 200 });
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    expect(await world.post("report_in", worker.reportIn)).toMatchObject(RETIRED);
  });

  it("leaves the session that holds its position served as before", async () => {
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    expect(await world.post("heartbeat", {}, asSession(lead))).toMatchObject({ status: 200 });
  });
});

describe("a session replaced before its position's drain ended", () => {
  it("is told by its report-in run again that it was replaced, as its token is", async () => {
    const replacedWorld = httpWorld();
    replacedWorld.host.identity.signIn("ada-credential", "ada");
    try {
      const { worker: last, replaced } = await drainingWorker(replacedWorld, { workerSessions: 2 });
      if (replaced === undefined) throw new Error("No first session was reported in");
      await replacedWorld.post("hand_over", { commandId: "hand-over" }, asSession(last));

      expect([
        await replacedWorld.post("heartbeat", {}, asSession(replaced)),
        await replacedWorld.post("report_in", replaced.reportIn),
        await replacedWorld.post("report_in", last.reportIn),
      ]).toMatchObject([
        { status: 401, body: { error: { code: "session_replaced", stop: true } } },
        { status: 401, body: { error: { code: "session_replaced", stop: true } } },
        RETIRED,
      ]);
    } finally {
      replacedWorld.dispose();
    }
  });
  it("whose call was checked before the drain ended, is told it was replaced by the charter, the list, receive and the hand-over", async () => {
    // The calls a token's check let through before the drain ended, made without the boundary: the first session,
    // generation 1, was replaced by the second, whose hand-over then retired the position. Only the last session is
    // told its position retired.
    const replacedWorld = httpWorld();
    replacedWorld.host.identity.signIn("ada-credential", "ada");
    try {
      const { worker: last } = await drainingWorker(replacedWorld, { workerSessions: 2 });
      await replacedWorld.post("hand_over", { commandId: "hand-over" }, asSession(last));
      const calls = (generation: number) => {
        const session = { kind: "position", position: made(positionId(last.position)), generation } as const;
        const topology = made(topologyName("build"));
        return replacedWorld.core(async (core, host, context) => [
          await core.fetchCharter(host, {
            command: { commandId: command(`charter-${generation}`), position: session.position, generation },
            context,
          }),
          await core.listPositions(host, { request: { topology, caller: session, after: 0 }, context }),
          await core.receiveMail(host, {
            request: { topology, caller: session, after: 0, returns: "passed_over" },
            context,
          }),
          await core.receiveMail(host, {
            request: { topology, caller: { ...session, kind: "mailbox_token" }, after: 0, returns: "passed_over" },
            context,
          }),
          await core.handOver(host, {
            command: { commandId: command(`hand-over-${generation}`), position: session.position, generation },
            context,
          }),
        ]);
      };

      expect(await calls(1)).toEqual([
        { ok: false, error: { code: "charter_session_not_current" } },
        { ok: false, error: { code: "session_replaced" } },
        { ok: false, error: { code: "mailbox_session_not_current" } },
        { ok: false, error: { code: "mailbox_session_not_current" } },
        { ok: false, error: { code: "hand_over_session_not_current" } },
      ]);
      expect(await calls(2)).toEqual([
        { ok: false, error: { code: "session_position_retired" } },
        { ok: false, error: { code: "session_position_retired" } },
        { ok: false, error: { code: "session_position_retired" } },
        { ok: false, error: { code: "session_position_retired" } },
        { ok: false, error: { code: "session_position_retired" } },
      ]);
    } finally {
      replacedWorld.dispose();
    }
  });
});

describe("an owner's end of a drain", () => {
  const ending = (position: string, commandId = "end") => ({ commandId, topology: "build", position });

  it("refuses the session's report-in run again with the stop", async () => {
    await world.post("end_drain", ending(worker.position), ADA);

    expect(await world.post("report_in", worker.reportIn)).toMatchObject(RETIRED);
  });

  it("retires the position, whatever its session has done, and stops its tokens", async () => {
    expect(await world.post("end_drain", ending(worker.position), ADA)).toMatchObject({
      status: 200,
      body: { result: { position: worker.position, retiredIn: 2 } },
    });
    expect(await statusOf(worker.position)).toBe("retired");
    expect(await world.post("heartbeat", {}, asSession(worker))).toMatchObject(RETIRED);
    expect(await world.post("hand_over", { commandId: "hand-over" }, asSession(worker))).toMatchObject(RETIRED);
  });

  it("is refused to a person who is not an owner, before anything of the position is told", async () => {
    expect([
      await world.post("end_drain", ending(worker.position), BEA),
      await world.post("end_drain", ending("no-such-position", "end-unknown"), BEA),
    ]).toMatchObject([
      { status: 403, body: { error: { code: "drain_end_not_owner" } } },
      { status: 403, body: { error: { code: "drain_end_not_owner" } } },
    ]);
    expect(await statusOf(worker.position)).toBe("draining");
  });

  it("is refused to a session, the draining one as draining and any other as not a person", async () => {
    expect([
      await world.post("end_drain", ending(worker.position), asSession(worker)),
      await world.post("end_drain", ending(worker.position), asSession(lead)),
    ]).toMatchObject([
      { status: 409, body: { error: { code: "position_draining" } } },
      { status: 403, body: { error: { code: "caller_not_allowed" } } },
    ]);
    expect(await statusOf(worker.position)).toBe("draining");
  });

  it("is refused for a position never created, or of another topology, alike", async () => {
    expect([
      await world.post("end_drain", ending("no-such-position"), ADA),
      await world.post("end_drain", { commandId: "other", topology: "other", position: worker.position }, ADA),
    ]).toMatchObject([
      { status: 404, body: { error: { code: "position_unknown" } } },
      // ada owns no topology named other, which is judged first.
      { status: 403, body: { error: { code: "drain_end_not_owner" } } },
    ]);
  });

  it("is refused for a position of another topology that the person also owns, as unknown", async () => {
    await world.post(
      "apply_topology",
      {
        commandId: "apply-other",
        topology: "other",
        baseVersion: 0,
        document: { topology: "other", teams: { ops: { lead: { role: "lead" } } } },
      },
      ADA,
    );

    expect(
      await world.post("end_drain", { commandId: "end", topology: "other", position: worker.position }, ADA),
    ).toMatchObject({ status: 404, body: { error: { code: "position_unknown" } } });
    expect(await statusOf(worker.position)).toBe("draining");
  });

  it("under a command id handled for another person, throws, whether the first was refused or not", async () => {
    await endDrainDirect(worker.position, "bea", "end-refused");
    await endDrainDirect(worker.position, "ada", "end-done");
    // Both owners at the retries, so neither is refused as one who is not (#408) before the check of who it was for.
    expect(
      await world.post("bind_role", { commandId: "bind", topology: "build", person: "bea", role: "owner" }, ADA),
    ).toMatchObject({ status: 200 });

    await expect(endDrainDirect(worker.position, "ada", "end-refused")).rejects.toThrow();
    await expect(endDrainDirect(worker.position, "bea", "end-done")).rejects.toThrow();
  });

  it("is refused for a position that holds its key, and for one whose drain has ended", async () => {
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));

    expect([
      await world.post("end_drain", ending(lead.position, "end-lead"), ADA),
      await world.post("end_drain", ending(worker.position, "end-worker"), ADA),
    ]).toMatchObject([
      { status: 409, body: { error: { code: "position_not_draining" } } },
      { status: 409, body: { error: { code: "position_retired" } } },
    ]);
  });

  it("run again under the same command id, gives the first answer", async () => {
    const first = await world.post("end_drain", ending(worker.position), ADA);

    expect(await world.post("end_drain", ending(worker.position), ADA)).toEqual(first);
  });

  it("under one command id for another topology, is a command of its own, judged again", async () => {
    await world.post("end_drain", { commandId: "end", topology: "other", position: worker.position }, ADA);

    expect(await world.post("end_drain", ending(worker.position), ADA)).toMatchObject({
      status: 200,
      body: { result: { position: worker.position, retiredIn: 2 } },
    });
  });

  it("under one command id for another position, is a command of its own", async () => {
    await world.post("end_drain", ending(worker.position), ADA);

    expect(await world.post("end_drain", ending(lead.position), ADA)).toMatchObject({
      status: 409,
      body: { error: { code: "position_not_draining" } },
    });
  });
});

// A position id the owner gave that nothing checked, refused before the position was found of the topology named, is
// the owner's own text: a token pasted where a position's id goes is one, since an authentication code has an id's
// shape (#413).
const PASTED = "5d2f8a1c3e7b9d4f6a0c2e4b8d1f3a5c7e9b0d2f4a6c8e1b3d5f7a9c0e2b4d6f";

/** Every 16 characters of `text`, which a search for it looks for, as the CLI's search for a token does. */
function piecesOf(text: string): readonly string[] {
  return Array.from({ length: text.length - 15 }, (_, start) => text.slice(start, start + 16));
}

async function holdsAnyPiece(text: string): Promise<boolean> {
  const values = await world.everyValue();
  return values.some((value) => typeof value === "string" && piecesOf(text).some((piece) => value.includes(piece)));
}

async function storedOutcome(id: string): Promise<unknown> {
  const rows = await world.core((_core, host) =>
    host.storage.transaction((tx) => tx.query("SELECT outcome FROM command_outcomes WHERE command_id = ?", [id])),
  );
  return JSON.parse(String(rows[0]?.outcome));
}

describe("an owner's end of a drain refused before the position was found", () => {
  it.each([
    ["a person who is not an owner", "bea", "drain_end_not_owner"],
    ["an owner, for a position never created", "ada", "position_unknown"],
  ])("by %s keeps no part of the id named, and answers as before", async (_name, person, code) => {
    expect(await endDrainDirect(PASTED, person, "end")).toEqual({ ok: false, error: { code } });

    // The search can find what it looks for: the code and the person the refusal was judged for are stored with it.
    expect(await holdsAnyPiece(`"code":"${code}"`)).toBe(true);
    expect(await holdsAnyPiece(`"endedBy":"${person}"}`)).toBe(true);
    expect(await holdsAnyPiece(PASTED)).toBe(false);
  });

  it("keeps the digest of the text `position:<id>`, as a value written out", async () => {
    await endDrainDirect(PASTED, "ada", "end");

    // The SHA-256 of "position:" and PASTED, from `sha256sum`, not from the code under test: hashing
    // other text would turn the retry of every refusal already stored into a throw.
    expect(await storedOutcome("end")).toEqual({
      kind: "error",
      error: {
        code: "position_unknown",
        positionDigest: "a0e081773423119f67d14e32cc8604a405ad17201126942295eb28b4c15d1824",
        endedBy: "ada",
      },
    });
  });

  it("by an owner who has since lost the role is refused afresh with the code alone, and keeps no part of the id", async () => {
    // A refusal judged afresh on a retry is neither stored nor answered with what it was judged for (#408).
    await endDrainDirect(PASTED, "ada", "end");
    // An owner may unbind their own role only while another owner remains.
    expect(
      await world.post("bind_role", { commandId: "bind", topology: "build", person: "bea", role: "owner" }, ADA),
    ).toMatchObject({ status: 200 });
    expect(
      await world.post("unbind_role", { commandId: "unbind", topology: "build", person: "ada", role: "owner" }, ADA),
    ).toMatchObject({ status: 200 });

    expect(await endDrainDirect(PASTED, "ada", "end")).toEqual({ ok: false, error: { code: "drain_end_not_owner" } });
    expect(await holdsAnyPiece(PASTED)).toBe(false);
  });

  it("keeps the id of a position found of the topology, which the position checked", async () => {
    await world.post("hand_over", { commandId: "hand-over" }, asSession(worker));
    expect(await endDrainDirect(worker.position, "ada", "end")).toEqual({
      ok: false,
      error: { code: "position_retired" },
    });

    expect(await storedOutcome("end")).toEqual({
      kind: "error",
      error: { code: "position_retired", position: worker.position, endedBy: "ada" },
    });
  });

  it("answers a retry as the first call was answered, and appends nothing", async () => {
    await endDrainDirect(PASTED, "ada", "end-unknown");
    await endDrainDirect(PASTED, "bea", "end-not-owner");
    const log = await world.log();

    expect(await endDrainDirect(PASTED, "ada", "end-unknown")).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
    expect(await endDrainDirect(PASTED, "bea", "end-not-owner")).toEqual({
      ok: false,
      error: { code: "drain_end_not_owner" },
    });
    expect(await world.log()).toEqual(log);
  });

  it.each([
    ["another position never created", "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d", "ada"],
    ["a position that exists", "worker", "ada"],
    ["another person", PASTED, "bea"],
  ])("throws when its command id comes again for %s", async (_name, position, person) => {
    await endDrainDirect(PASTED, "ada", "end");
    // Both owners at the retry, so neither is refused as one who is not (#408) before the check of who it was for.
    expect(
      await world.post("bind_role", { commandId: "bind", topology: "build", person: "bea", role: "owner" }, ADA),
    ).toMatchObject({ status: 200 });

    await expect(endDrainDirect(position === "worker" ? worker.position : position, person, "end")).rejects.toThrow();
  });

  // A digest that is not 64 lowercase hex digits is no SHA-256 the core wrote, so the read throws.
  it.each([
    ["63 digits", "a".repeat(63), "throws"],
    ["65 digits", "a".repeat(65), "throws"],
    ["upper case", "A".repeat(64), "throws"],
    ["a letter past f", `${"a".repeat(63)}g`, "throws"],
    ["64 lowercase hex digits", "a".repeat(64), "reads"],
  ])("on a retry of a refusal whose kept digest has %s %s", async (_name, digest, ending) => {
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, ?, ?, ?)", [
          "end",
          "EndDrain",
          JSON.stringify({
            kind: "error",
            error: { code: "position_unknown", positionDigest: digest, endedBy: "ada" },
          }),
          7_000,
        ]),
      ),
    );

    // Read, a digest of the right shape that is not the id's own is a retry for another position, which throws too:
    // so the throws above are told from it by their words, or a schema that read any digest would pass them.
    const thrown = await endDrainDirect(PASTED, "ada", "end").then(
      () => "answered",
      (error: unknown) => String(error),
    );
    expect(thrown.includes("was handled for another caller or position")).toBe(ending === "reads");
    expect(thrown).not.toBe("answered");
  });

  it.each([
    ["drain_end_not_owner", "bea"],
    ["position_unknown", "ada"],
  ])("answers a retry of a %s refusal stored before #413, which keeps the id, as before", async (code, person) => {
    // What a refused end of a drain stored before #413: the position as the request gave it.
    const stored = "3d9f1b7a-0c4e-4b2a-9e6d-8f1a2c3b4d5e";
    await world.core((_core, host) =>
      host.storage.transaction((tx) =>
        tx.exec("INSERT INTO command_outcomes (command_id, command_name, outcome, recorded_at) VALUES (?, ?, ?, ?)", [
          "end",
          "EndDrain",
          JSON.stringify({ kind: "error", error: { code, position: stored, endedBy: person } }),
          7_000,
        ]),
      ),
    );
    const log = await world.log();

    expect(await endDrainDirect(stored, person, "end")).toEqual({ ok: false, error: { code } });
    expect(await world.log()).toEqual(log);
    // One who is no owner is refused afresh before the check of what the refusal was for (#408); an owner meets it.
    if (code === "drain_end_not_owner") {
      expect(await endDrainDirect(PASTED, person, "end")).toEqual({ ok: false, error: { code } });
    } else {
      await expect(endDrainDirect(PASTED, person, "end")).rejects.toThrow();
    }
  });
});
