import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { KEY } from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { olderMigrations } from "../../test-support/older-migrations.ts";
import { TEAM } from "../../test-support/role-invite/role-invite-world.ts";
import {
  counting,
  type StandingInviteWorld,
  standingInviteWorld,
} from "../../test-support/standing-invite/standing-invite-world.ts";
import { command, made } from "../../test-support/topology/topology-world.ts";
import { CredentialKey } from "../credential/credential.ts";
import { dueAt, returnsDueAt } from "../due/due.ts";
import type { NewEvent } from "../event/event.ts";
import { type Command, type Handler, handle } from "../handler/handler.ts";
import { PRESENCE_WINDOW, presenceEnds } from "../last-heard/last-heard.ts";
import { Position } from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { animals, firstWords } from "../position-name/words.ts";
import { ok } from "../result/result.ts";
import { runDue } from "../run-due/run-due.ts";
import { type StandingInviteId, standingInviteId } from "../standing-invite-id/standing-invite-id.ts";
import { instant } from "../time/time.ts";
import {
  parseGroupKey,
  parsePositionKey,
  parseTeamPath,
  roleName,
  topologyName,
} from "../topology-document/topology-names.ts";
import { type IssueStandingInvite, readStandingInviteText, StandingInvite } from "./standing-invite.ts";
import { revokeReplacedInvite } from "./standing-invite-policies.ts";

// Given an applied topology, when a standing invite is issued, revoked or
// joined through its handlers, then what each call returns and what the log
// and the tables keep. The rules a join chooses its seat by are the model's,
// tested beside it; these show the handlers read what the model needs, in
// the command's own transaction, and bind what it decides.

let world: StandingInviteWorld;
beforeEach(async () => {
  world = standingInviteWorld();
  const applied = await world.apply();
  if (!applied.ok) throw new Error(`The topology did not apply: ${applied.error.code}`);
});
afterEach(() => world.dispose());

const MINUTE = 60_000;
const BUILD = made(topologyName("build"));
const WORKERS = {
  kind: "role",
  team: made(parseTeamPath("payments")),
  role: made(roleName("worker")),
  seats: 2,
} as const;

function issueCommand(id = "issue", by = "ada"): IssueStandingInvite {
  return { commandId: command(id), topology: BUILD, covers: WORKERS, issuedBy: { kind: "person", id: by } };
}

/** Issues the workers' invite, with two seats, at one second, and returns its id and text. */
async function issued() {
  const result = await world.issue(issueCommand(), counting(1_000, "invite"));
  if (!result.ok) throw new Error(`The invite was not issued: ${result.error.code}`);
  return result.value;
}

function at(milliseconds: number) {
  return counting(milliseconds, "unused");
}

describe("issuing a standing invite", () => {
  it("returns its text, which reads back as its id under the credential key, and keeps the text nowhere", async () => {
    const invite = await issued();
    expect(invite.id).toBe("invite-1");
    expect(invite.topology).toBe("build");
    expect(invite.covers).toEqual({
      kind: "role",
      team: "payments",
      role: "worker",
      positions: ["position-3", "position-4", "position-5"],
      seats: 2,
      direct: "not_allowed",
    });
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([["credential_key", KEY]])));
    expect(await readStandingInviteText(key, invite.text)).toEqual({ ok: true, value: invite.id });
    const values = await world.everyValue();
    const text = invite.text.reveal();
    expect(values.some((value) => typeof value === "string" && value.includes(text))).toBe(false);
    // The HMAC alone is not kept either: a value holding the text's last part would be a key to forge it.
    const hmac = text.slice(text.lastIndexOf(".") + 1);
    expect(values.some((value) => typeof value === "string" && value.includes(hmac))).toBe(false);
  });

  it("returns the same invite and text to a retry by the same owner, and issues nothing again", async () => {
    const first = await issued();
    const retried = await world.issue(issueCommand(), counting(2_000, "other"));
    if (!retried.ok) throw new Error(`The retry was refused: ${retried.error.code}`);
    expect(retried.value.id).toBe(first.id);
    expect(retried.value.text.reveal()).toBe(first.text.reveal());
    const issues = (await world.log()).filter((event) => event.type === "StandingInviteIssued");
    expect(issues).toHaveLength(1);
  });

  it("refuses one who does not own the topology, and stores nothing in the invite's stream", async () => {
    const refused = await world.issue(issueCommand("issue", "bob"), counting(1_000, "invite"));
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_not_owner" } });
    expect((await world.load(made(standingInviteId("invite-1")))).model.state).toEqual({ status: "absent" });
  });

  it("refuses a retry by one who does not own the topology, whoever first sent the command", async () => {
    await issued();
    const refused = await world.issue(issueCommand("issue", "bob"), counting(2_000, "other"));
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_not_owner" } });
    const issues = (await world.log()).filter((event) => event.type === "StandingInviteIssued");
    expect(issues).toHaveLength(1);
  });
});

describe("issuing a standing invite that replaces another", () => {
  const harness = { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-a" } as const;

  async function replacing(replaces: StandingInviteId, id: string, ms: number, seats = 2) {
    const result = await world.issue(
      { ...issueCommand(id), covers: { ...WORKERS, seats }, replaces },
      counting(ms, id),
    );
    if (!result.ok) throw new Error(`The replacement was not issued: ${result.error.code}`);
    return result.value;
  }

  it("stores the revoke of the one it replaces beside its issue, asserted by its issuer, and records the chain", async () => {
    const first = await issued();
    const second = await replacing(first.id, "second", 2_000);
    const third = await replacing(second.id, "third", 3_000);
    const log = await world.log();
    const issues = log.filter((event) => event.type === "StandingInviteIssued");
    expect(issues.map((event) => [event.stream.id, event.payload.replaces])).toEqual([
      ["invite-1", []],
      ["second-1", ["invite-1"]],
      ["third-1", ["second-1", "invite-1"]],
    ]);
    const revokes = log.filter((event) => event.type === "StandingInviteRevoked");
    expect(revokes.map((event) => [event.stream.id, event.assertedBy, event.payload, event.commandId])).toEqual([
      [
        "invite-1",
        { kind: "person", id: "ada" },
        { revokedBy: { kind: "person", id: "ada" }, replacedBy: second.id },
        "second",
      ],
      [
        "second-1",
        { kind: "person", id: "ada" },
        { revokedBy: { kind: "person", id: "ada" }, replacedBy: third.id },
        "third",
      ],
    ]);
    const joined = await world.join({ commandId: command("join"), invite: first.id }, at(4_000));
    expect(joined).toEqual({ ok: false, error: { code: "standing_invite_revoked" } });
    // The owner's list tells each replaced invite by its replacement, and none of them as revoked by an owner.
    const listed = (await world.invites(BUILD)).entries;
    expect(listed.map(({ invite, revokedAt, replaced }) => ({ invite, revokedAt, replaced }))).toEqual([
      { invite: first.id, revokedAt: undefined, replaced: { at: 2_000, by: second.id } },
      { invite: second.id, revokedAt: undefined, replaced: { at: 3_000, by: third.id } },
      { invite: third.id, revokedAt: undefined, replaced: undefined },
    ]);
    expect(listed[0]).not.toHaveProperty("revokedAt");
    expect(listed[2]).not.toHaveProperty("replaced");
  });

  // The list's version 1 kept a replacement's time as `revoked_at`, so a workspace
  // opened after #493's second change rebuilds the table from the log.
  it("moves a replacement the list kept as a revoke to its replaced time once the workspace is opened again", async () => {
    const first = await issued();
    const second = await replacing(first.id, "second", 2_000);
    // As a workspace from before step 26 opens: the table without the step's columns, the step
    // not recorded, the list at version 1 and the replacement's time where version 1 kept it.
    await world.within((host) =>
      host.storage.transaction(async (tx) => {
        await tx.exec("DROP INDEX person_sent", []);
        await tx.exec("DROP INDEX inbox_collection", []);
        await tx.exec("ALTER TABLE inbox DROP COLUMN collect_by", []);
        await tx.exec("ALTER TABLE command_outcomes DROP COLUMN request_fingerprint", []);
        await tx.exec("DROP TABLE group_positions", []);
        await tx.exec("DROP TABLE position_names", []);
        // Step 27's indexes, the parts of a session's unread mail.
        for (const index of ["inbox_unreceipted", "inbox_receipted"]) await tx.exec(`DROP INDEX ${index}`, []);
        await tx.exec("ALTER TABLE standing_invites DROP COLUMN replaced_at", []);
        await tx.exec("ALTER TABLE standing_invites DROP COLUMN replaced_by", []);
        await tx.exec("UPDATE standing_invites SET revoked_at = 2000 WHERE invite = ?", [first.id]);
        await tx.exec("DROP TABLE message_others", []);
        await olderMigrations(tx, 26);
        await tx.exec("UPDATE projector_versions SET version = 1 WHERE projector = 'standing_invites'", []);
      }),
    );

    const [entry] = (await world.invites(BUILD)).entries;
    expect(entry).toMatchObject({ invite: first.id, replaced: { at: 2_000, by: second.id } });
    expect(entry).not.toHaveProperty("revokedAt");
  });

  it("returns the same invite to a retry, and stores neither its issue nor its revoke again", async () => {
    const first = await issued();
    const second = await replacing(first.id, "second", 2_000);
    const retried = await world.issue({ ...issueCommand("second"), replaces: first.id }, counting(3_000, "other"));
    if (!retried.ok) throw new Error(`The retry was refused: ${retried.error.code}`);
    expect(retried.value.id).toBe(second.id);
    expect(retried.value.text.reveal()).toBe(second.text.reveal());
    const log = await world.log();
    expect(log.filter((event) => event.type === "StandingInviteIssued")).toHaveLength(2);
    expect(log.filter((event) => event.type === "StandingInviteRevoked")).toHaveLength(1);
  });

  it("gives a session that joined by the first its seat back by the third, after two renewals", async () => {
    const first = await issued();
    await world.join({ commandId: command("join-a"), invite: first.id, harness }, at(2_000));
    await world.join({ commandId: command("join-b"), invite: first.id }, at(2_500));
    const second = await replacing(first.id, "second", 3_000);
    const third = await replacing(second.id, "third", 4_000);
    // Silent past the presence window, so the same harness id takes its own seat back rather than a free one.
    const later = 2_000 + PRESENCE_WINDOW + 2 * MINUTE;
    const again = await world.join({ commandId: command("join-c"), invite: third.id, harness }, at(later));
    expect(again).toEqual({ ok: true, value: { position: "position-3", generation: 2, charterVersion: 1 } });
    const { model } = await world.loadPosition(made(positionId("position-3")));
    expect(model.state.status === "bound" && model.state.session.boundBy).toEqual({
      kind: "standing_invite",
      id: third.id,
    });
  });

  it("takes as many seats as the chain holds, and refuses one past them, naming each position held", async () => {
    const first = await issued();
    await world.join({ commandId: command("join-a"), invite: first.id }, at(2_000));
    await world.join({ commandId: command("join-b"), invite: first.id }, at(2_500));
    const refused = await world.issue(
      { ...issueCommand("fewer"), covers: { ...WORKERS, seats: 1 }, replaces: first.id },
      counting(3_000, "fewer"),
    );
    expect(refused).toEqual({
      ok: false,
      error: { code: "standing_invite_seats_held", positions: ["payments/worker-1", "payments/worker-2"] },
    });
    expect((await world.log()).filter((event) => event.type === "StandingInviteRevoked")).toEqual([]);
    expect((await replacing(first.id, "same", 4_000, 2)).id).toBe("same-1");
  });

  it("refuses to name again an invite already replaced, and an invite never issued", async () => {
    const first = await issued();
    await replacing(first.id, "second", 2_000);
    expect(await world.issue({ ...issueCommand("again"), replaces: first.id }, counting(3_000, "again"))).toEqual({
      ok: false,
      error: { code: "standing_invite_already_replaced" },
    });
    expect(
      await world.issue(
        { ...issueCommand("unknown"), replaces: made(standingInviteId("never-issued")) },
        counting(3_000, "unknown"),
      ),
    ).toEqual({ ok: false, error: { code: "standing_invite_unknown" } });
  });

  it("issues only one of two replacements of one invite, and revokes that invite once, for the first", async () => {
    const first = await issued();
    const second = await replacing(first.id, "second", 2_000);
    expect(await world.issue({ ...issueCommand("rival"), replaces: first.id }, counting(3_000, "rival"))).toEqual({
      ok: false,
      error: { code: "standing_invite_already_replaced" },
    });
    const log = await world.log();
    expect(log.filter((event) => event.type === "StandingInviteIssued").map((event) => event.stream.id)).toEqual([
      "invite-1",
      "second-1",
    ]);
    expect(
      log
        .filter((event) => event.type === "StandingInviteRevoked")
        .map((event) => [event.stream.id, event.payload.replacedBy]),
    ).toEqual([["invite-1", second.id]]);
  });

  it("throws, storing nothing, when the invite named refuses the revoke the policy asks of it", async () => {
    const first = await issued();
    await replacing(first.id, "second", 2_000);
    const log = await world.log();
    const UNJUDGED = StandingInvite.stream(made(standingInviteId("unjudged-1")));
    // Unlike the issue, this decision judges nothing of the invite it names, so the policy alone meets it replaced.
    const unjudged: Handler<Command, { readonly code: "never" }> = {
      name: "UnjudgedReplacement",
      error: z.strictObject({ code: z.literal("never") }),
      streams: () => ({ reads: [UNJUDGED], writes: [UNJUDGED] }),
      decide: async (models, command, context) => {
        await models.load(StandingInvite, UNJUDGED.id);
        return ok([
          {
            type: "StandingInviteIssued",
            v: 1,
            stream: UNJUDGED,
            assertedBy: { kind: "person", id: "ada" },
            occurredAt: context.now,
            commandId: command.commandId,
            payload: {
              topology: BUILD,
              covers: first.covers,
              expiresAt: made(instant(9_000_000)),
              issuedBy: { kind: "person", id: "ada" },
              replaces: [first.id],
            },
          },
        ]);
      },
      policies: [revokeReplacedInvite],
    };
    await expect(
      world.within((host) =>
        handle(host.storage, { handler: unjudged, command: { commandId: command("unjudged") }, context: at(3_000) }),
      ),
    ).rejects.toThrow("Policy RevokeReplacedInvite was refused standing_invite_already_replaced");
    expect(await world.log()).toEqual(log);
    expect(await world.everyValue()).not.toContain("UnjudgedReplacement");
  });

  // The owners' ruling on PR #513: the likeliest reason to revoke is a leaked
  // text, and an owner who revokes first and issues second must still find
  // the seats its sessions hold.
  it("replaces an invite its owner revoked, and gives the seat's session its seat back by the new invite", async () => {
    const first = await issued();
    await world.join({ commandId: command("join-a"), invite: first.id, harness }, at(2_000));
    const revoke = {
      commandId: command("revoke"),
      topology: BUILD,
      invite: first.id,
      revokedBy: { kind: "person", id: "ada" },
    } as const;
    expect((await world.revoke(revoke, at(3_000))).ok).toBe(true);
    const second = await replacing(first.id, "second", 4_000);
    expect(
      (await world.log())
        .filter((event) => event.type === "StandingInviteRevoked")
        .map((event) => [event.stream.id, event.payload]),
    ).toEqual([
      ["invite-1", { revokedBy: { kind: "person", id: "ada" } }],
      ["invite-1", { revokedBy: { kind: "person", id: "ada" }, replacedBy: second.id }],
    ]);
    expect((await world.load(first.id)).model.state).toMatchObject({
      revoked: { kind: "replaced", at: 4_000, replacedBy: second.id, revoked: { by: "ada", at: 3_000 } },
    });
    // The owner's list keeps the owner's own revoke time beside the replacement's.
    const listed = (await world.invites(BUILD)).entries.find((each) => each.invite === first.id);
    expect(listed).toMatchObject({ revokedAt: 3_000, replaced: { at: 4_000, by: second.id } });

    // The session's machine was wiped: it holds no kept session, and its harness id is all it brings.
    const later = 2_000 + PRESENCE_WINDOW + 2 * MINUTE;
    const again = await world.join({ commandId: command("join-b"), invite: second.id, harness }, at(later));
    expect(again).toEqual({ ok: true, value: { position: "position-3", generation: 2, charterVersion: 1 } });
    const { model } = await world.loadPosition(made(positionId("position-3")));
    expect(model.state.status === "bound" && model.state.session.boundBy).toEqual({
      kind: "standing_invite",
      id: second.id,
    });

    // The leaked text is still refused, and the revoked invite cannot be replaced a second time.
    expect(await world.join({ commandId: command("join-c"), invite: first.id }, at(later + 1))).toEqual({
      ok: false,
      error: { code: "standing_invite_revoked" },
    });
    expect(await world.issue({ ...issueCommand("again"), replaces: first.id }, counting(later + 2, "again"))).toEqual({
      ok: false,
      error: { code: "standing_invite_already_replaced" },
    });
  });
});

describe("revoking a standing invite", () => {
  it("revokes it for new joins, and a retry by the same owner is answered the same", async () => {
    const invite = await issued();
    const revoke = {
      commandId: command("revoke"),
      topology: BUILD,
      invite: invite.id,
      revokedBy: { kind: "person", id: "ada" },
    } as const;
    expect(await world.revoke(revoke, at(2_000))).toEqual({ ok: true, value: undefined });
    expect(await world.revoke(revoke, at(3_000))).toEqual({ ok: true, value: undefined });
    const revokes = (await world.log()).filter((event) => event.type === "StandingInviteRevoked");
    expect(revokes).toHaveLength(1);
    const joined = await world.join({ commandId: command("join"), invite: invite.id }, at(4_000));
    expect(joined).toEqual({ ok: false, error: { code: "standing_invite_revoked" } });
  });

  it("refuses an invite never issued as invalid", async () => {
    const refused = await world.revoke(
      {
        commandId: command("revoke"),
        topology: BUILD,
        invite: made(standingInviteId("never-issued")),
        revokedBy: { kind: "person", id: "ada" },
      },
      at(2_000),
    );
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_invalid" } });
  });

  it("refuses one who does not own the invite's topology", async () => {
    const invite = await issued();
    const refused = await world.revoke(
      { commandId: command("revoke"), topology: BUILD, invite: invite.id, revokedBy: { kind: "person", id: "bob" } },
      at(2_000),
    );
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_not_owner" } });
  });

  it("refuses an invite of another topology as invalid, and revokes nothing", async () => {
    const invite = await issued();
    const refused = await world.revoke(
      {
        commandId: command("revoke"),
        topology: made(topologyName("other")),
        invite: invite.id,
        revokedBy: { kind: "person", id: "ada" },
      },
      at(2_000),
    );
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_invalid" } });
    const revokes = (await world.log()).filter((event) => event.type === "StandingInviteRevoked");
    expect(revokes).toEqual([]);
  });
});

describe("joining by a standing invite", () => {
  it("binds the first free position, by the invite, at the generation the join recorded", async () => {
    const invite = await issued();
    const joined = await world.join({ commandId: command("join-a"), invite: invite.id }, at(2_000));
    expect(joined).toEqual({ ok: true, value: { position: "position-3", generation: 1, charterVersion: 1 } });
    const { model } = await world.loadPosition(made(positionId("position-3")));
    expect(model.state.status).toBe("bound");
    if (model.state.status !== "bound") return;
    expect(model.state.session.boundBy).toEqual({ kind: "standing_invite", id: invite.id });
    const log = await world.log();
    const last = log.slice(-2).map((event) => [event.type, event.v, event.stream.id]);
    expect(last).toEqual([
      ["StandingInviteRedeemed", 1, "invite-1"],
      ["SessionBound", 4, "position-3"],
    ]);
  });

  it("returns the same seat to a retry while that session is current, and joins nothing again", async () => {
    const invite = await issued();
    const join = { commandId: command("join-a"), invite: invite.id } as const;
    const first = await world.join(join, at(2_000));
    expect(await world.join(join, at(3_000))).toEqual(first);
    const joins = (await world.log()).filter((event) => event.type === "StandingInviteRedeemed");
    expect(joins).toHaveLength(1);
  });

  it("tells a retry that its join lapsed once a later join took the seat back", async () => {
    const invite = await issued();
    const harness = { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-a" } as const;
    const first = { commandId: command("join-a"), invite: invite.id, harness } as const;
    await world.join(first, at(2_000));
    // Silent past the presence window, so a later join with the same harness id takes its own seat back.
    const later = 2_000 + PRESENCE_WINDOW + 2 * MINUTE;
    const again = await world.join({ commandId: command("join-b"), invite: invite.id, harness }, at(later));
    expect(again).toEqual({ ok: true, value: { position: "position-3", generation: 2, charterVersion: 1 } });
    expect(await world.join(first, at(later + MINUTE))).toEqual({
      ok: false,
      error: { code: "standing_invite_join_lapsed" },
    });
  });

  it("reads each seat's last contact, so a seat heard from within the window is not taken back", async () => {
    const invite = await issued();
    const harness = { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-a" } as const;
    await world.join({ commandId: command("join-a"), invite: invite.id, harness }, at(2_000));
    await world.join({ commandId: command("join-b"), invite: invite.id }, at(3_000));
    const later = 2_000 + PRESENCE_WINDOW + 2 * MINUTE;
    // The first seat was heard from a minute ago; the second never since its binding, so it is silent.
    await world.heard({
      position: made(positionId("position-3")),
      generation: 1,
      at: made(instant(later - MINUTE)),
      kind: "other",
    });
    const joined = await world.join({ commandId: command("join-c"), invite: invite.id, harness }, at(later));
    expect(joined).toEqual({ ok: true, value: { position: "position-4", generation: 2, charterVersion: 1 } });
  });

  it("answers a kept session that is current with already joined, binding nothing", async () => {
    const invite = await issued();
    const harness = { variable: "CLAUDE_CODE_SESSION_ID", id: "conversation-a" } as const;
    await world.join({ commandId: command("join-a"), invite: invite.id, harness }, at(2_000));
    const again = await world.join(
      {
        commandId: command("join-b"),
        invite: invite.id,
        harness,
        kept: { position: made(positionId("position-3")), generation: 1 },
      },
      at(3_000),
    );
    expect(again).toEqual({
      ok: false,
      error: { code: "standing_invite_already_joined", position: "position-3", generation: 1 },
    });
    const joins = (await world.log()).filter((event) => event.type === "StandingInviteRedeemed");
    expect(joins).toHaveLength(1);
  });

  it("refuses an invite whose issuer no longer signs in", async () => {
    const invite = await issued();
    world.identity.signsIn("ada", "removed");
    const refused = await world.join({ commandId: command("join-a"), invite: invite.id }, at(2_000));
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_issuer_gone" } });
  });

  it("throws, storing nothing, while the directory does not answer, so the join is tried again", async () => {
    const invite = await issued();
    world.identity.signsIn("ada", "unavailable");
    const join = { commandId: command("join-a"), invite: invite.id } as const;
    await expect(world.join(join, at(2_000))).rejects.toThrow(/cannot tell whether ada signs in/);
    world.identity.signsIn("ada", "signs_in");
    expect(await world.join(join, at(3_000))).toEqual({
      ok: true,
      value: { position: "position-3", generation: 1, charterVersion: 1 },
    });
  });

  it("gives a retry its seat back while the directory does not answer, since a retry reads no issuer", async () => {
    const invite = await issued();
    const join = { commandId: command("join-a"), invite: invite.id } as const;
    const first = await world.join(join, at(2_000));
    world.identity.signsIn("ada", "unavailable");
    expect(await world.join(join, at(3_000))).toEqual(first);
  });

  it("refuses a join by a revoked invite while the directory does not answer, asking it nothing", async () => {
    const invite = await issued();
    const revoke = {
      commandId: command("revoke"),
      topology: BUILD,
      invite: invite.id,
      revokedBy: { kind: "person", id: "ada" },
    } as const;
    expect((await world.revoke(revoke, at(2_000))).ok).toBe(true);
    world.identity.signsIn("ada", "unavailable");
    const refused = await world.join({ commandId: command("join-a"), invite: invite.id }, at(3_000));
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_revoked" } });
  });

  it("refuses a join at its expiry while the directory does not answer, asking it nothing", async () => {
    const invite = await issued();
    world.identity.signsIn("ada", "unavailable");
    const refused = await world.join({ commandId: command("join-a"), invite: invite.id }, at(invite.expiresAt));
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_expired" } });
  });

  it("asks the directory for a join the moment before its expiry, so one that does not answer throws", async () => {
    const invite = await issued();
    world.identity.signsIn("ada", "unavailable");
    const join = { commandId: command("join-a"), invite: invite.id } as const;
    await expect(world.join(join, at(invite.expiresAt - 1))).rejects.toThrow(/cannot tell whether ada signs in/);
  });

  it("refuses an invite never issued as invalid, asking the directory nothing", async () => {
    world.identity.signsIn("ada", "unavailable");
    const refused = await world.join(
      { commandId: command("join-a"), invite: made(standingInviteId("never-issued")) },
      at(2_000),
    );
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_invalid" } });
  });

  it("gives the minute to try again once the invite's seats are present", async () => {
    const invite = await issued();
    await world.join({ commandId: command("join-a"), invite: invite.id }, at(2_000));
    await world.join({ commandId: command("join-b"), invite: invite.id }, at(3_000));
    const refused = await world.join({ commandId: command("join-c"), invite: invite.id }, at(4_000));
    // The first seat's binding at two seconds is its last contact: it falls silent once its presence ends.
    const silent = presenceEnds(made(instant(2_000)));
    expect(refused).toEqual({
      ok: false,
      error: { code: "standing_invite_no_position", retryAt: Math.ceil(silent / MINUTE) * MINUTE },
    });
  });
});

describe("the owner's list of standing invites", () => {
  it("lists each invite with what its issue recorded, its joins and its revoke, and never its text", async () => {
    const invite = await issued();
    await world.join({ commandId: command("join-a"), invite: invite.id }, at(2_000));
    await world.join({ commandId: command("join-b"), invite: invite.id }, at(3_000));
    await world.revoke(
      { commandId: command("revoke"), topology: BUILD, invite: invite.id, revokedBy: { kind: "person", id: "ada" } },
      at(4_000),
    );
    const page = await world.invites(BUILD);
    expect(page).toEqual({
      entries: [
        {
          cursor: expect.any(Number),
          invite: "invite-1",
          topology: "build",
          covers: invite.covers,
          issuedAt: 1_000,
          issuedBy: "ada",
          expiresAt: invite.expiresAt,
          joins: 2,
          lastJoinedAt: 3_000,
          revokedAt: 4_000,
        },
      ],
      next: expect.any(Number),
      more: false,
    });
    expect(JSON.stringify(page)).not.toContain(invite.text.reveal());
  });

  it("lists an invite never joined with no last join and no revoke", async () => {
    await issued();
    const [entry] = (await world.invites(BUILD)).entries;
    expect(entry).not.toHaveProperty("lastJoinedAt");
    expect(entry).not.toHaveProperty("revokedAt");
    expect(entry).not.toHaveProperty("refused");
    expect(entry?.joins).toBe(0);
  });

  it("says a `direct` grant refuses an invite's joins once the role it covers holds one", async () => {
    const invite = await issued();
    expect((await world.invites(BUILD)).entries[0]).not.toHaveProperty("refused");
    const directs = { ...TEAM, roles: { worker: { grants: [{ may: "direct", over: "team", to: ["worker"] }] } } };
    const applied = await world.apply(directs, 1);
    if (!applied.ok) throw new Error(`The second apply was refused: ${applied.error.code}`);
    expect((await world.invites(BUILD)).entries[0]).toMatchObject({ refused: "direct_not_allowed" });
    // The list says what a join meets.
    const refused = await world.join({ commandId: command("join-a"), invite: invite.id }, at(2_000));
    expect(refused).toEqual({ ok: false, error: { code: "standing_invite_direct_not_allowed" } });
  });

  it("says no grant refuses an invite of a position whose role directs, issued with the owner's word", async () => {
    const lead = { kind: "position", position: made(parsePositionKey("payments/lead")), direct: "allowed" } as const;
    const issuedLead = await world.issue({ ...issueCommand("issue-lead"), covers: lead }, counting(1_000, "invite"));
    if (!issuedLead.ok) throw new Error(`The lead's invite was not issued: ${issuedLead.error.code}`);
    const [entry] = (await world.invites(BUILD)).entries;
    expect(entry).toMatchObject({ covers: { kind: "position", position: "position-1", direct: "allowed" } });
    expect(entry).not.toHaveProperty("refused");
  });

  it("lists no invite of another topology", async () => {
    await issued();
    expect((await world.invites(made(topologyName("other")))).entries).toEqual([]);
  });
});

describe("the position list", () => {
  it("names the standing invite a position's current binding joined by", async () => {
    const invite = await issued();
    await world.join({ commandId: command("join-a"), invite: invite.id }, at(2_000));
    const entries = (await world.positions(BUILD)).entries;
    const joined = entries.filter((entry) => entry.joinedBy !== undefined);
    expect(joined.map((entry) => [entry.position, entry.joinedBy, entry.generation])).toEqual([
      ["position-3", "invite-1", 1],
    ]);
  });
});

async function storedGroupIssue() {
  const invite = made(standingInviteId("group-invite"));
  const stream = StandingInvite.stream(invite);
  const request = issueCommand("group-issue");
  const covers = {
    kind: "group",
    group: "payments/builders",
    role: "lead",
    appliedIn: 1,
    seats: 1,
    direct: "not_allowed",
  } as const;
  const handler: Handler<Command, { readonly code: "never" }> = {
    name: "IssueStandingInvite",
    error: z.strictObject({ code: z.literal("never") }),
    streams: () => ({ reads: [stream], writes: [stream] }),
    decide: async (models, call, context) => {
      await models.load(StandingInvite, invite);
      return ok([
        {
          type: "StandingInviteIssued",
          v: 2,
          commandId: call.commandId,
          stream,
          assertedBy: request.issuedBy,
          occurredAt: context.now,
          payload: {
            topology: BUILD,
            covers,
            issuedBy: request.issuedBy,
            expiresAt: made(instant(9000)),
            replaces: [],
          },
        },
      ]);
    },
  };
  await world.within((host) => handle(host.storage, { handler, command: request, context: at(1000) }));
  return { invite, covers, request };
}

it("reads a stored group issue on retry and in the list, but opens no position and cannot replace it with a role", async () => {
  const numbered = await issued();
  const { invite, covers, request } = await storedGroupIssue();
  const log = await world.log();
  const retry = await world.issue(request, at(2000));
  expect(retry.ok && retry.value.covers).toStrictEqual(covers);
  expect((await world.load(invite)).model.state).toMatchObject({ covers });
  expect((await world.invites(BUILD)).entries).toMatchObject([
    { invite: numbered.id, covers: numbered.covers },
    { invite, covers, refused: "direct_not_allowed" },
  ]);
  expect((await world.load(numbered.id)).model.state).toMatchObject({ covers: numbered.covers });
  expect(await world.join({ commandId: command("join-group"), invite }, at(3000))).toMatchObject({
    ok: false,
    error: { code: "standing_invite_outdated" },
  });
  expect(await world.issue({ ...issueCommand("replace-group"), replaces: invite }, at(4000))).toMatchObject({
    ok: false,
    error: { code: "standing_invite_replacement_elsewhere" },
  });
  expect(await world.join({ commandId: command("late-group"), invite }, at(9000))).toMatchObject({
    ok: false,
    error: { code: "standing_invite_expired" },
  });
  expect(await world.log()).toStrictEqual(log);
});

/** Seed a later writer's command without enabling group joins in this release. */
async function storedJoin(
  invite: StandingInviteId,
  name: string,
  previous?: string,
  change?: (events: NewEvent[]) => void,
  retry = false,
) {
  const position = made(positionId(name));
  const stream = Position.stream(position);
  const old = previous === undefined ? undefined : made(positionId(previous));
  const commandId = command(`${retry ? "return" : "join"}-${name}`);
  const boundBy = { kind: "standing_invite", id: invite };
  const streams = [StandingInvite.stream(invite), stream, ...(old === undefined ? [] : [Position.stream(old)])];
  const handler: Handler<Command, { readonly code: "never" }> = {
    name: "JoinStandingInvite",
    error: z.strictObject({ code: z.literal("never") }),
    streams: () => ({ reads: streams, writes: streams }),
    decide: async (models, call, context) => {
      await models.load(StandingInvite, invite);
      await models.load(Position, position);
      if (old !== undefined) await models.load(Position, old);
      const common = {
        commandId: call.commandId,
        assertedBy: { kind: "control_plane" },
        occurredAt: context.now,
      } as const;
      const events: NewEvent[] = [
        {
          ...common,
          type: "StandingInviteRedeemed",
          v: 1,
          stream: StandingInvite.stream(invite),
          payload: { position, generation: 1 },
        },
      ];
      if (old !== undefined)
        events.push({
          ...common,
          type: "PositionRetired",
          v: 2,
          stream: Position.stream(old),
          payload: { topologyVersion: 1, ended: { by: "replaced", generation: 1 } },
        });
      events.push(
        {
          ...common,
          type: "PositionCreated",
          v: 2,
          stream,
          payload: {
            topology: BUILD,
            topologyVersion: 1,
            key: `payments/builders.${name}`,
            team: "payments",
            role: "lead",
            origin: { kind: "join", group: "payments/builders", name, credential: boundBy },
          },
        },
        { ...common, type: "SessionBound", v: 4, stream, payload: { generation: 1, boundBy, charterVersion: 1 } },
      );
      if (retry) {
        const [redeemed, , bound] = events;
        if (!redeemed || !bound) throw new Error("Missing binding");
        events.splice(
          0,
          3,
          { ...redeemed, payload: { position, generation: 2, replaced: { generation: 1 } } },
          { ...bound, payload: { ...bound.payload, generation: 2 } },
        );
      }
      change?.(events);
      return ok(events);
    },
  };
  await world.within((host) =>
    handle(host.storage, { handler, command: { commandId }, context: at(old === undefined ? 2000 : 3000) }),
  );
  return { commandId, invite };
}

it("replays a creation and a replacement, checking the old seat again without changing any table", async () => {
  const { invite } = await storedGroupIssue();
  const first = await storedJoin(invite, "maple-otter");
  const before = await world.everyValue();
  expect(await world.join(first, at(2500))).toEqual(ok({ position: "maple-otter", generation: 1, charterVersion: 1 }));
  expect(await world.everyValue()).toEqual(before);
  const next = await storedJoin(invite, "river-fox", "maple-otter");
  const after = await world.everyValue();
  expect(await world.join(next, at(4000))).toEqual(ok({ position: "river-fox", generation: 1, charterVersion: 1 }));
  expect(await world.join(first, at(4000))).toMatchObject({
    ok: false,
    error: { code: "standing_invite_join_lapsed" },
  });
  expect(await world.everyValue()).toEqual(after);
});

it.each([true, false])("checks the original group on a same-seat retry (group %s)", async (group) => {
  const { invite } = await storedGroupIssue();
  const name = group ? "maple-otter" : "position-3";
  if (group) await storedJoin(invite, name);
  else {
    const numbered = await issued();
    expect(await world.join({ commandId: command("numbered"), invite: numbered.id }, at(1500))).toMatchObject({
      ok: true,
      value: { position: name },
    });
  }
  const next = await storedJoin(invite, name, undefined, undefined, true);
  const before = await world.everyValue();
  if (group) expect(await world.join(next, at(4000))).toEqual(ok({ position: name, generation: 2, charterVersion: 1 }));
  else await expect(world.join(next, at(4000))).rejects.toThrow("outside its group");
  expect(await world.everyValue()).toEqual(before);
});

it("checks the old generation against its binding before retirement", async () => {
  const { invite } = await storedGroupIssue();
  await storedJoin(invite, "maple-otter");
  const next = await storedJoin(invite, "river-fox", "maple-otter", (events) => {
    const retired = events[1];
    if (!retired) throw new Error("Missing retirement");
    events[1] = { ...retired, payload: { ...retired.payload, ended: { by: "replaced", generation: 7 } } };
  });
  const before = await world.everyValue();
  await expect(world.join(next, at(4000))).rejects.toThrow("requires generation 7");
  expect(await world.everyValue()).toEqual(before);
});

it.each([
  "other group",
  "other credential",
  "creation version",
  "retirement version",
  "extra event",
  "missing creation",
  "wrong retirement",
  "same stream",
  "wrong creation",
  "wrong binding",
] as const)("rejects a stored replacement with %s", async (fault) => {
  const { invite } = await storedGroupIssue();
  await storedJoin(invite, "maple-otter");
  const next = await storedJoin(invite, "river-fox", "maple-otter", (events) => {
    const [, retired, created, bound] = events;
    if (!retired || !created || !bound) throw new Error("Missing test events");
    switch (fault) {
      case "other group":
      case "other credential": {
        const group = fault === "other group" ? "payments/others" : "payments/builders";
        const credential = { kind: "standing_invite", id: fault === "other credential" ? "other" : invite };
        events[2] = {
          ...created,
          payload: {
            ...created.payload,
            key: `${group}.river-fox`,
            origin: { kind: "join", group, name: "river-fox", credential },
          },
        };
        break;
      }
      case "creation version":
        events[2] = { ...created, payload: { ...created.payload, topologyVersion: 2 } };
        break;
      case "retirement version":
        events[1] = { ...retired, payload: { ...retired.payload, topologyVersion: 2 } };
        break;
      case "extra event":
        events.splice(2, 0, retired);
        break;
      case "missing creation":
        events.splice(1, 2);
        break;
      case "wrong retirement":
        events[1] = { ...retired, payload: { topologyVersion: 1, ended: { by: "owner", generation: 1 } } };
        break;
      case "same stream":
        events[1] = { ...retired, stream: bound.stream };
        break;
      case "wrong creation":
        events[2] = { ...created, stream: retired.stream };
        break;
      case "wrong binding":
        events[3] = { ...bound, payload: { ...bound.payload, boundBy: { kind: "standing_invite", id: "other" } } };
        break;
    }
  });
  const before = await world.everyValue();
  await expect(world.join(next, at(4000))).rejects.toThrow("JoinStandingInvite stored");
  expect(await world.everyValue()).toEqual(before);
});

describe("standing group seats", () => {
  const group = made(parseGroupKey("payments/builders"));
  const document = (up_to: number) => ({
    ...TEAM,
    teams: { payments: { ...TEAM.teams.payments, builders: { role: "worker", up_to } } },
  });
  const invite = made(standingInviteId("builders-1"));
  const harness = { variable: "CLAUDE_CODE_SESSION_ID", id: "first" } as const;
  const join = (id: string, time: number, own = false) =>
    world.join({ commandId: command(id), invite, ...(own ? { harness } : {}) }, counting(time, id));
  beforeEach(async () => {
    expect((await world.apply(document(2), 1)).ok).toBe(true);
    const result = await world.issue(
      { ...issueCommand(), covers: { kind: "group", group, seats: 2 } },
      counting(1000, "builders"),
    );
    expect(result.ok && result.value.id).toBe(invite);
  });

  async function oneSeat() {
    const result = await world.issue(
      { ...issueCommand("one"), covers: { kind: "group", group, seats: 1 } },
      counting(1100, "single"),
    );
    if (!result.ok) throw new Error(result.error.code);
    const invite = result.value.id;
    return (id: string, time: number) => world.join({ commandId: command(id), invite }, counting(time, id));
  }

  it("counts another credential against the ceiling even with a chain seat free", async () => {
    const other = await oneSeat();
    expect((await other("elsewhere", 2000)).ok).toBe(true);
    expect((await join("first", 3000)).ok).toBe(true);
    expect(await join("extra", 4000)).toMatchObject({ ok: false, error: { code: "standing_invite_no_position" } });
  });

  it("holds a one-seat chain to its limit below the ceiling", async () => {
    const single = await oneSeat();
    expect((await single("first", 2000)).ok).toBe(true);
    expect(await single("extra", 3000)).toMatchObject({ ok: false, error: { code: "standing_invite_no_position" } });
  });

  async function recreate() {
    expect((await world.apply(TEAM, 2)).ok).toBe(true);
    expect((await world.apply(document(2), 3)).ok).toBe(true);
  }

  it("refuses a join after the same group key and role return", async () => {
    await recreate();
    expect(await join("later", 4000)).toEqual({ ok: false, error: { code: "standing_invite_outdated" } });
  });

  it("refuses renewal after the same group key and role return", async () => {
    await recreate();
    const renewal = await world.issue(
      { ...issueCommand("renew"), covers: { kind: "group", group, seats: 2 }, replaces: invite },
      counting(4000, "next"),
    );
    expect(renewal).toEqual({ ok: false, error: { code: "standing_invite_replacement_elsewhere" } });
  });

  it.each([{ seats: 0 }, { seats: 2, direct: "allowed" }] as const)(
    "refuses invalid group seats %j at issuance",
    async (options) => {
      const result = await world.issue(
        { ...issueCommand("invalid"), covers: { kind: "group", group, ...options } },
        counting(2000, "invalid"),
      );
      expect(result).toEqual({ ok: false, error: { code: "standing_invite_seats_out_of_range" } });
    },
  );

  it("allows a silent harness back but refuses a fresh seat when names run out", async () => {
    expect((await join("first", 2000, true)).ok).toBe(true);
    await world.within((host) =>
      host.storage.transaction((tx) =>
        tx.exec(
          "INSERT OR IGNORE INTO position_names (name) SELECT a.value || '-' || b.value FROM json_each(?) a CROSS JOIN json_each(?) b",
          [JSON.stringify(firstWords), JSON.stringify(animals)],
        ),
      ),
    );
    const later = presenceEnds(made(instant(2000)));
    expect(await join("again", later, true)).toMatchObject({ ok: true, value: { position: "first-1", generation: 2 } });
    expect(await join("fresh", later + 1)).toEqual({ ok: false, error: { code: "position_names_exhausted" } });
  });

  it("leaves returns due when notifying the retired seat fails after commit", async () => {
    const single = await oneSeat();
    expect((await single("first", 2000)).ok).toBe(true);
    const later = presenceEnds(made(instant(2000)));
    await world.within(async (host) => host.notify.failNext());
    await expect(single("replacement", later)).rejects.toThrow("fail its notice for first-1");
    expect((await world.log()).slice(-3)).toMatchObject([
      { type: "PositionRetired", stream: { id: "first-1" } },
      { type: "PositionCreated" },
      { type: "SessionBound" },
    ]);
    const at = await world.within((host) =>
      host.storage.transaction((tx) => dueAt(tx, { kind: "returns", stream: "first-1" })),
    );
    expect(at).toBe(returnsDueAt(later));
  });

  it("returns to a silent seat before opening another, then replaces the longest silent seat even above a lowered ceiling", async () => {
    const first = await join("first", 2000, true);
    expect(first).toMatchObject({ ok: true, value: { position: "first-1", generation: 1 } });
    const later = presenceEnds(made(instant(2000)));
    expect(await join("own", later, true)).toMatchObject({ ok: true, value: { position: "first-1", generation: 2 } });
    expect(await join("second", later + 1)).toMatchObject({ ok: true, value: { position: "second-1", generation: 1 } });
    expect(await join("busy", later + 2)).toMatchObject({ ok: false, error: { code: "standing_invite_no_position" } });
    expect((await world.apply(document(1), 2)).ok).toBe(true);
    const now = presenceEnds(made(instant(later + 1)));
    const third = await join("third", now);
    expect(third).toMatchObject({ ok: true, value: { position: "third-1", generation: 1 } });
    expect((await world.log()).slice(-4)).toMatchObject([
      { type: "StandingInviteRedeemed" },
      { type: "PositionRetired", stream: { id: "first-1" }, payload: { ended: { by: "replaced", generation: 2 } } },
      { type: "PositionCreated" },
      { type: "SessionBound" },
    ]);
    const log = await world.log();
    expect(await join("third", now + 1)).toEqual(third);
    expect(await world.log()).toEqual(log);
  });

  it("rechecks permission to direct on each join even when a silent seat could return", async () => {
    expect((await join("first", 2000, true)).ok).toBe(true);
    const directs = {
      ...document(2),
      roles: { worker: { grants: [{ may: "direct", over: "team", to: ["worker"] }] } },
    };
    expect((await world.apply(directs, 2)).ok).toBe(true);
    expect(await join("again", presenceEnds(made(instant(2000))), true)).toEqual({
      ok: false,
      error: { code: "standing_invite_direct_not_allowed" },
    });
  });

  it("tells once per committed generation, retrying failed notices without exposing the harness or invite text", async () => {
    const first = await join("first", 2000, true);
    expect(await join("first", 2100, true)).toEqual(first);
    const later = presenceEnds(made(instant(2000)));
    expect((await join("again", later, true)).ok).toBe(true);
    await world.within(async (host) => {
      host.tellPeople.failNext();
      const failures: string[] = [];
      const run = (now: number) => runDue(host, { context: at(now), passedOver: (mark) => failures.push(mark.kind) });
      await run(later + 1);
      expect(failures).toEqual(["standing_join"]);
      expect(host.tellPeople.told).toHaveLength(1);
      await run(later + MINUTE + 2);
      await run(later + 2 * MINUTE + 2);
      expect(host.tellPeople.told).toHaveLength(2);
      for (const told of host.tellPeople.told)
        expect(told).toEqual({
          kind: "standing_join",
          topology: BUILD,
          text: expect.stringMatching(
            /^A session joined group payments\/builders as payments\/builders\.[a-z-]+ with standing invite builders-1\.$/,
          ),
        });
    });
  });

  it("redeclares predecessor seats and keeps the same silent harness through renewal", async () => {
    expect((await join("first", 2000, true)).ok).toBe(true);
    const next = await world.issue(
      { ...issueCommand("renew"), covers: { kind: "group", group, seats: 1 }, replaces: invite },
      counting(3000, "renewed"),
    );
    if (!next.ok) throw new Error(next.error.code);
    const renewal = { invite: next.value.id, harness, commandId: command("return") };
    const later = presenceEnds(made(instant(2000)));
    expect(await world.join(renewal, counting(later, "again"))).toMatchObject({
      ok: true,
      value: { position: "first-1", generation: 2 },
    });
    const events = await world.log();
    expect(events.filter((event) => event.commandId === renewal.commandId).map((event) => event.type)).toEqual([
      "StandingInviteRedeemed",
      "SessionBound",
    ]);
    expect(await world.join(renewal, counting(later + 1, "retry"))).toMatchObject({
      ok: true,
      value: { position: "first-1", generation: 2 },
    });
    expect(await world.log()).toEqual(events);
  });

  it("bounds issuance by the ceiling and counts seats across a replacement chain", async () => {
    const request = { ...issueCommand("next"), covers: { kind: "group", group, seats: 1 }, replaces: invite } as const;
    expect(
      await world.issue(
        { ...request, commandId: command("too-many"), covers: { ...request.covers, seats: 3 } },
        counting(1200, "big"),
      ),
    ).toMatchObject({ ok: false, error: { code: "standing_invite_seats_out_of_range" } });
    expect((await join("first", 2000)).ok).toBe(true);
    expect((await join("second", 3000)).ok).toBe(true);
    expect(await world.issue(request, counting(4000, "next"))).toMatchObject({
      ok: false,
      error: { code: "standing_invite_seats_held" },
    });
  });
});
