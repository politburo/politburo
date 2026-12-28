import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Answer, DOCUMENT, type HttpWorld, httpWorld, resultOf } from "../../test-support/http/http-world.ts";
import {
  issuedStandingInviteAnswer,
  listedPositionsAnswer,
  listedStandingInvitesAnswer,
  reportedInAnswer,
} from "../http-operations/http-operations.ts";

// Given a topology an owner applied, when its owner issues, lists and revokes
// a standing invite over HTTP and a session reports in with one (#490), then
// the answers, the log, and what the workspace keeps: the invite's text in
// the issue's answer alone.

let world: HttpWorld;
beforeEach(async () => {
  world = httpWorld();
  world.host.identity.signIn("ada-credential", "ada");
  world.host.identity.signIn("bea-credential", "bea");
  const applied = await world.post(
    "apply_topology",
    { commandId: "apply", topology: "build", baseVersion: 0, document: DOCUMENT },
    ADA,
  );
  expect(applied.status, JSON.stringify(applied.body)).toBe(200);
});
afterEach(() => world.dispose());

/** A second topology, of the same teams, that bea applies and so owns, and ada does not. */
async function applyOther(): Promise<void> {
  const applied = await world.post(
    "apply_topology",
    { commandId: "apply-other", topology: "other", baseVersion: 0, document: { ...DOCUMENT, topology: "other" } },
    BEA,
  );
  expect(applied.status, JSON.stringify(applied.body)).toBe(200);
}

const ADA = { person: "ada-credential" } as const;
const BEA = { person: "bea-credential" } as const;

/** The header a client sends that reads keys the released CLIs up to 0.5.0 did not. */
const READS = { "politburo-charter": "reads" } as const;

/** The lead's position id, as the apply that is each test's first request gives it. */
const LEAD = "id-1";

/** An invite to the lead's position, which may direct, so it carries the owner's word. */
const TO_LEAD = { kind: "position", position: "payments/lead", direct: "allowed" } as const;

function issue(body: object = {}, options: { readonly person: string } = ADA): Promise<Answer> {
  return world.post(
    "issue_standing_invite",
    { commandId: "standing", topology: "build", covers: TO_LEAD, ...body },
    { ...options, now: 20_000 },
  );
}

async function issued() {
  return issuedStandingInviteAnswer.parse(resultOf(await issue()));
}

function reportIn(code: string, body: object = {}, now = 30_000): Promise<Answer> {
  return world.post("report_in", { commandId: "report", code, ...body }, { now });
}

function list(options: { readonly person: string } = ADA): Promise<Answer> {
  return world.post("list_standing_invites", { topology: "build", after: 0 }, { ...options, now: 40_000 });
}

function refusal(answer: Answer): { readonly status: number; readonly error: unknown } {
  const body = answer.body;
  if (typeof body !== "object" || body === null || !("error" in body)) {
    throw new Error(`Expected a refusal, got ${answer.status} ${JSON.stringify(body)}`);
  }
  return { status: answer.status, error: body.error };
}

/** Every value the workspace keeps, as text, with the log's payloads. */
async function kept(): Promise<string> {
  return JSON.stringify([await world.everyValue(), await world.log()]);
}

describe("issue_standing_invite", () => {
  it("answers its id, what it covers, its expiry and its text, which nothing kept holds", async () => {
    const invite = await issued();

    expect(invite).toEqual({
      id: invite.id,
      topology: "build",
      covers: { kind: "position", position: LEAD, direct: "allowed" },
      // Ninety days from the call, when no lifetime is given.
      expiresAt: 20_000 + 90 * 24 * 3_600_000,
      code: invite.code,
    });
    expect(invite.code.startsWith(`pbsi_${invite.id}.`)).toBe(true);
    expect(await kept()).not.toContain(invite.code.slice(invite.code.indexOf(".") + 1));
  });

  it("gives the same invite and text to the same command sent again, appending nothing", async () => {
    const first = await issue();
    const log = await world.log();

    expect(await issue()).toEqual(first);
    expect(await world.log()).toEqual(log);
  });

  it("refuses a person who does not own the topology, storing nothing they could replay", async () => {
    expect(refusal(await issue({}, BEA))).toEqual({ status: 403, error: { code: "standing_invite_not_owner" } });
  });

  it("refuses an invite to a role that may direct without the owner's word", async () => {
    const covers = { kind: "position", position: "payments/lead" };

    expect(refusal(await issue({ covers }))).toEqual({
      status: 403,
      error: { code: "standing_invite_direct_not_allowed" },
    });
  });

  it("refuses a request that does not parse, naming what", async () => {
    for (const [covers, path] of [
      [{ kind: "position", position: "no-team" }, ["covers", "position"]],
      [{ kind: "role", team: "payments", role: "lead", seats: 1.5 }, ["covers", "seats"]],
      [{ kind: "position", position: "payments/lead", direct: "not_allowed" }, ["covers", "direct"]],
    ] as const) {
      expect(refusal(await issue({ covers })), JSON.stringify(covers)).toEqual({
        status: 400,
        error: { code: "request_invalid", path },
      });
    }
  });
});

describe("list_standing_invites", () => {
  it("lists an owner's invites with what each covers and how it was used, never its text", async () => {
    const invite = await issued();
    resultOf(await reportIn(invite.code));
    const answer = await list();
    const page = listedStandingInvitesAnswer.parse(resultOf(answer));

    expect(page).toEqual({
      invites: [
        {
          id: invite.id,
          topology: "build",
          covers: { kind: "position", position: LEAD, direct: "allowed" },
          issuedAt: 20_000,
          issuedBy: "ada",
          expiresAt: invite.expiresAt,
          joins: 1,
          lastJoinedAt: 30_000,
        },
      ],
      next: page.next,
      more: false,
    });
    expect(JSON.stringify(answer.body)).not.toContain(invite.code);
  });

  it("refuses a person who does not own the topology", async () => {
    await issued();

    expect(refusal(await list(BEA))).toEqual({ status: 403, error: { code: "standing_invite_list_not_owner" } });
  });
});

describe("revoke_standing_invite", () => {
  it("revokes an invite for new joins, which the list then shows", async () => {
    const invite = await issued();
    const revoked = await world.post(
      "revoke_standing_invite",
      { commandId: "revoke", topology: "build", invite: invite.id },
      { ...ADA, now: 25_000 },
    );

    expect(resultOf(revoked)).toEqual({ invite: invite.id });
    expect(refusal(await reportIn(invite.code))).toEqual({ status: 401, error: { code: "standing_invite_revoked" } });
    const page = listedStandingInvitesAnswer.parse(resultOf(await list()));
    expect(page.invites.map((each) => each.revokedAt)).toEqual([25_000]);
  });

  it("refuses a person who does not own the invite's topology", async () => {
    const invite = await issued();

    expect(
      refusal(
        await world.post("revoke_standing_invite", { commandId: "revoke", topology: "build", invite: invite.id }, BEA),
      ),
    ).toEqual({ status: 403, error: { code: "standing_invite_not_owner" } });
  });

  it("refuses an owner of another topology who names their own, as an invite never issued, and revokes nothing", async () => {
    const invite = await issued();
    await applyOther();

    const refused = await world.post(
      "revoke_standing_invite",
      { commandId: "revoke", topology: "other", invite: invite.id },
      BEA,
    );

    const never = await world.post(
      "revoke_standing_invite",
      { commandId: "revoke-never", topology: "other", invite: "never-issued" },
      BEA,
    );
    expect(refusal(refused)).toEqual(refusal(never));
    expect(refusal(refused).error).toEqual({ code: "standing_invite_invalid" });
    expect((await world.log()).filter((event) => event.type === "StandingInviteRevoked")).toEqual([]);
    expect((await reportIn(invite.code)).status).toBe(200);
  });
});

describe("report_in with a standing invite", () => {
  it("binds by another topology's invite only a position of that topology, which its own owners judged", async () => {
    await applyOther();
    const theirs = issuedStandingInviteAnswer.parse(
      resultOf(
        await world.post(
          "issue_standing_invite",
          { commandId: "standing-other", topology: "other", covers: TO_LEAD },
          { ...BEA, now: 20_000 },
        ),
      ),
    );

    const reported = reportedInAnswer.parse(resultOf(await reportIn(theirs.code)));

    expect(reported.position).not.toBe(LEAD);
    const ours = listedPositionsAnswer.parse(
      resultOf(
        await world.post("list_positions", { topology: "build", after: 0 }, { ...ADA, now: 40_000, headers: READS }),
      ),
    );
    expect(ours.positions.map((each) => ({ id: each.id, joinedBy: each.joinedBy }))).toEqual([{ id: LEAD }]);
    const other = listedPositionsAnswer.parse(
      resultOf(
        await world.post("list_positions", { topology: "other", after: 0 }, { ...BEA, now: 40_000, headers: READS }),
      ),
    );
    expect(other.positions.map((each) => ({ id: each.id, joinedBy: each.joinedBy }))).toEqual([
      { id: reported.position, joinedBy: theirs.id },
    ]);
  });

  it("gives a retry its first seat, judged in the invite's own topology, and takes the same command id with another topology's invite as a join of that one", async () => {
    await applyOther();
    const ours = await issued();
    const theirs = issuedStandingInviteAnswer.parse(
      resultOf(
        await world.post(
          "issue_standing_invite",
          { commandId: "standing-other", topology: "other", covers: TO_LEAD },
          { ...BEA, now: 20_000 },
        ),
      ),
    );
    const seat = (answer: Answer) => {
      const reported = reportedInAnswer.parse(resultOf(answer));
      return { position: reported.position, generation: reported.generation };
    };

    expect(seat(await reportIn(ours.code))).toEqual({ position: LEAD, generation: 1 });
    expect(seat(await reportIn(ours.code, {}, 31_000))).toEqual({ position: LEAD, generation: 1 });
    // The command id is scoped to the invite it presents, so the other invite's is a join of its own, in its topology.
    const crossed = seat(await reportIn(theirs.code, {}, 32_000));
    expect(crossed.position).not.toBe(LEAD);
    expect(crossed.generation).toBe(1);
    expect(seat(await reportIn(ours.code, {}, 33_000))).toEqual({ position: LEAD, generation: 1 });
    expect(seat(await reportIn(theirs.code, {}, 34_000))).toEqual(crossed);
  });

  it("binds a session to the position it covers, which the owner's list of positions names it by", async () => {
    const invite = await issued();
    const reported = reportedInAnswer.parse(
      resultOf(await reportIn(invite.code, { harness: { variable: "CLAUDE_SESSION_ID", id: "abc-1" } })),
    );

    expect({ position: reported.position, generation: reported.generation }).toEqual({ position: LEAD, generation: 1 });
    const owners = listedPositionsAnswer.parse(
      resultOf(
        await world.post("list_positions", { topology: "build", after: 0 }, { ...ADA, now: 40_000, headers: READS }),
      ),
    );
    expect(owners.positions.map((each) => each.joinedBy)).toEqual([invite.id]);
    const sessions = listedPositionsAnswer.parse(
      resultOf(
        await world.post(
          "list_positions",
          { topology: "build", after: 0 },
          { authorization: `Bearer ${reported.token}`, now: 40_000, headers: READS },
        ),
      ),
    );
    expect(sessions.positions.map((each) => each.joinedBy)).toEqual([undefined]);
    expect(await kept()).not.toContain(invite.code.slice(invite.code.indexOf(".") + 1));
  });

  it("refuses a kept session that is the invite's current one for the same harness, binding nothing", async () => {
    const invite = await issued();
    const harness = { variable: "CLAUDE_SESSION_ID", id: "abc-1" };
    resultOf(await reportIn(invite.code, { harness }));
    const log = await world.log();

    expect(
      refusal(
        await reportIn(
          invite.code,
          { commandId: "again", harness, session: { position: LEAD, generation: 1 } },
          31_000,
        ),
      ),
    ).toEqual({
      status: 409,
      error: { code: "standing_invite_already_joined", position: LEAD, generation: 1 },
    });
    expect(await world.log()).toEqual(log);
  });

  it("refuses a harness it cannot keep before reading the invite", async () => {
    const invite = await issued();
    for (const [harness, path] of [
      [{ variable: "", id: "abc-1" }, ["harness", "variable"]],
      [{ variable: "1ST", id: "abc-1" }, ["harness", "variable"]],
      [{ variable: "CLAUDE_SESSION_ID", id: "" }, ["harness", "id"]],
      [{ variable: "CLAUDE_SESSION_ID", id: "x".repeat(129) }, ["harness", "id"]],
      [{ variable: "CLAUDE_SESSION_ID", id: "has space" }, ["harness", "id"]],
    ] as const) {
      expect(refusal(await reportIn(invite.code, { harness })), JSON.stringify(harness)).toEqual({
        status: 400,
        error: { code: "request_invalid", path },
      });
    }
  });

  it("takes a harness id at its bound", async () => {
    const invite = await issued();

    expect((await reportIn(invite.code, { harness: { variable: "A", id: "x".repeat(128) } })).status).toBe(200);
  });

  // A text that does not check is refused as one code whatever it looks like, as every credential report_in takes is.
  it("refuses a forged invite as enrolment_code_invalid, keeping nothing of its text", async () => {
    const invite = await issued();
    const forged = `${invite.code.slice(0, -1)}${invite.code.endsWith("0") ? "1" : "0"}`;
    const answer = await reportIn(forged);

    expect(refusal(answer)).toEqual({ status: 401, error: { code: "enrolment_code_invalid" } });
    expect(JSON.stringify(answer.body)).not.toContain(forged);
    expect(await kept()).not.toContain(forged.slice(forged.indexOf(".") + 1));
  });

  it("refuses an expired invite, keeping nothing of its text in the stored refusal", async () => {
    const invite = await issued();
    const answer = await reportIn(invite.code, {}, invite.expiresAt);

    expect(refusal(answer)).toEqual({ status: 401, error: { code: "standing_invite_expired" } });
    expect(await kept()).not.toContain(invite.code.slice(invite.code.indexOf(".") + 1));
  });

  it("joins the moment before its expiry", async () => {
    const invite = await issued();

    expect((await reportIn(invite.code, {}, invite.expiresAt - 1)).status).toBe(200);
  });
});
