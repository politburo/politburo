import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  issuingAt,
  positionCreated,
} from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { command, firstOwnerBound, made } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "../credential/credential.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { CommandId } from "../event/event.ts";
import { Position } from "../position/position.ts";
import { positionId } from "../position-id/position-id.ts";
import { RoleBindings, type RoleBound } from "../role-bindings/role-bindings.ts";
import { type Duration, duration, instant } from "../time/time.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import { EnrolmentCode, type EnrolmentCodeIssued, type IssueEnrolmentCode } from "./enrolment-code.ts";

// Given events, when IssueEnrolmentCode, then the event, the code text and
// the error; and given an issued code, when a text is checked, then its id or
// enrolment_code_invalid.

let world: EnrolmentCodeWorld;
beforeEach(async () => {
  world = enrolmentCodeWorld();
  await world.given(positionCreated("position-1"), firstOwnerBound("ada"));
});
afterEach(() => world.dispose());

const HOUR = 3_600_000;
const MINUTE = 60_000;
const WEEK = 7 * 24 * HOUR;
const INVALID = { ok: false, error: { code: "enrolment_code_invalid" } };
const BUILD = made(topologyName("build"));

function lifetime(milliseconds: number): Duration {
  return made(duration(milliseconds));
}

function issue(overrides: Partial<IssueEnrolmentCode> = {}): IssueEnrolmentCode {
  return {
    commandId: command("issue"),
    topology: BUILD,
    position: made(positionId("position-1")),
    issuedBy: { kind: "person", id: "ada" },
    ...overrides,
  };
}

/** An EnrolmentCodeIssued as an earlier command would have recorded it, with its payload open to change. */
function issued(
  code: string,
  payload: Partial<EnrolmentCodeIssued["payload"]> = {},
  commandId: CommandId = command("earlier"),
): EnrolmentCodeIssued {
  return {
    type: "EnrolmentCodeIssued",
    v: 1,
    stream: { kind: "enrolment-code", id: code },
    assertedBy: { kind: "person", id: "ada" },
    occurredAt: made(instant(800)),
    commandId,
    payload: {
      position: made(positionId("position-1")),
      expiresAt: made(instant(800 + HOUR)),
      issuedBy: { kind: "person", id: "ada" },
      ...payload,
    },
  };
}

describe("a code never issued", () => {
  it("loads as absent at stream version 0", async () => {
    const loaded = await world.load(made(enrolmentCodeId("code-1")));

    expect(loaded.model.state).toEqual({ status: "absent" });
    expect(loaded.version).toBe(0);
  });
});

describe("issuing a code for a created position", () => {
  it("appends one EnrolmentCodeIssued in the code's own stream, asserted by the person who issued it", async () => {
    await world.issue(issue(), issuingAt(5_000));

    expect((await world.log()).slice(2)).toEqual([
      {
        type: "EnrolmentCodeIssued",
        v: 1,
        stream: { kind: "enrolment-code", id: "code-1" },
        streamVersion: 1,
        sequence: 3,
        assertedBy: { kind: "person", id: "ada" },
        occurredAt: 5_000,
        recordedAt: 5_000,
        commandId: "issue",
        payload: { position: "position-1", expiresAt: 5_000 + HOUR, issuedBy: { kind: "person", id: "ada" } },
      },
    ]);
  });

  it("returns the code's id, position and expiry, and its text: the id, a dot and 64 hex digits", async () => {
    const result = await world.issue(issue(), issuingAt(5_000));

    if (!result.ok) throw new Error(`Expected a code, got ${result.error.code}`);
    const { text, ...rest } = result.value;
    expect(rest).toEqual({ id: "code-1", position: "position-1", expiresAt: 5_000 + HOUR });
    expect(text.reveal()).toMatch(/^code-1\.[0-9a-f]{64}$/);
    expect(String(text)).toBe("redacted");
  });

  it("leaves the code loadable as issued, with its position, expiry and issuer", async () => {
    await world.issue(issue(), issuingAt(5_000));

    const loaded = await world.load(made(enrolmentCodeId("code-1")));
    expect(loaded.model.state).toEqual({
      status: "issued",
      position: "position-1",
      expiresAt: 5_000 + HOUR,
      issuedBy: { kind: "person", id: "ada" },
    });
    expect(loaded.version).toBe(1);
  });

  it("records only the issuer's kind and id, whatever else the command's issuer carries", async () => {
    await world.issue(issue({ issuedBy: { kind: "person", id: "ada", ...{ name: "Ada" } } }), issuingAt(5_000));

    const [, , event] = await world.log();
    expect(event?.payload).toEqual({
      position: "position-1",
      expiresAt: 5_000 + HOUR,
      issuedBy: { kind: "person", id: "ada" },
    });
  });

  it("gives the same text and id on a retry, computed again, and appends nothing", async () => {
    const first = await world.issue(issue(), issuingAt(5_000));

    // A later time, and new ids that would differ: the stored outcome decides.
    const again = await world.issue(issue({ lifetime: lifetime(MINUTE) }), {
      now: made(instant(9_000)),
      newId: () => "code-9",
    });

    if (!first.ok || !again.ok) throw new Error("Expected both to give a code");
    expect({ ...again.value, text: again.value.text.reveal() }).toEqual({
      ...first.value,
      text: first.value.text.reveal(),
    });
    expect(await world.log()).toHaveLength(3);
  });

  it("stores no code text, and no part of its code, in any table", async () => {
    const result = await world.issue(issue(), issuingAt(5_000));

    if (!result.ok) throw new Error(`Expected a code, got ${result.error.code}`);
    const text = result.value.text.reveal();
    const code = text.slice(text.indexOf(".") + 1);
    const values = await world.everyValue();
    // The search can find what it looks for: the id is stored, in the log.
    expect(values.some((value) => typeof value === "string" && value.includes("code-1"))).toBe(true);
    for (const secret of [text, code, code.slice(0, 16), code.slice(-16)]) {
      expect(values.filter((value) => typeof value === "string" && value.includes(secret))).toEqual([]);
    }
  });
});

describe("the lifetime of a code", () => {
  async function expiryFor(milliseconds: number): Promise<unknown> {
    const result = await world.issue(
      issue({ commandId: command(`issue-${milliseconds}`), lifetime: lifetime(milliseconds) }),
      { now: made(instant(5_000)), newId: () => `code-${milliseconds}` },
    );
    return result.ok ? result.value.expiresAt - 5_000 : result.error;
  }

  it("is an hour when the command gives none", async () => {
    const result = await world.issue(issue(), issuingAt(5_000));

    expect(result.ok && result.value.expiresAt).toBe(5_000 + HOUR);
  });

  it("is one minute at least: a minute is accepted, a millisecond less refused", async () => {
    expect(await expiryFor(MINUTE)).toBe(MINUTE);
    expect(await expiryFor(MINUTE - 1)).toEqual({ code: "enrolment_code_lifetime_out_of_range" });
  });

  it("is seven days at most: seven days are accepted, a millisecond more refused", async () => {
    expect(await expiryFor(WEEK)).toBe(WEEK);
    expect(await expiryFor(WEEK + 1)).toEqual({ code: "enrolment_code_lifetime_out_of_range" });
  });

  it("appends nothing when it is refused", async () => {
    await expiryFor(WEEK + 1);

    expect(await world.log()).toHaveLength(2);
  });
});

describe("issuing a code for a position never created", () => {
  it("is refused with position_unknown, appending nothing", async () => {
    const result = await world.issue(issue({ position: made(positionId("position-2")) }), issuingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "position_unknown" } });
    expect(await world.log()).toHaveLength(2);
  });

  it("is refused before the lifetime is looked at", async () => {
    const result = await world.issue(
      issue({ position: made(positionId("position-2")), lifetime: lifetime(WEEK + 1) }),
      issuingAt(5_000),
    );

    expect(result).toEqual({ ok: false, error: { code: "position_unknown" } });
  });
});

describe("who may issue a code", () => {
  const BO = { kind: "person", id: "bo" } as const;

  /** The RoleBound an owner's BindRole would have recorded, binding `person` as an owner of `topology`. */
  function boundByAda(person: string, topology = "build"): RoleBound {
    return {
      ...firstOwnerBound(person, topology),
      assertedBy: { kind: "person", id: "ada" },
      commandId: command(`bind-${person}`),
      payload: { person, role: "owner", boundBy: { kind: "person", id: "ada" } },
    };
  }

  it("is an owner of the topology the command names: anyone else is enrolment_code_not_owner, storing nothing", async () => {
    const result = await world.issue(issue({ issuedBy: BO }), issuingAt(5_000));

    expect(result).toEqual({ ok: false, error: { code: "enrolment_code_not_owner" } });
    expect(await world.log()).toHaveLength(2);
    expect((await world.everyValue()).filter((value) => typeof value === "string" && value.includes("code-1"))).toEqual(
      [],
    );
  });

  it("is judged before anything about the position or the lifetime", async () => {
    const unknown = await world.issue(
      issue({ commandId: command("unknown"), issuedBy: BO, position: made(positionId("position-2")) }),
      issuingAt(5_000),
    );
    const tooLong = await world.issue(
      issue({ commandId: command("too-long"), issuedBy: BO, lifetime: lifetime(WEEK + 1) }),
      issuingAt(5_000),
    );

    expect(unknown).toEqual({ ok: false, error: { code: "enrolment_code_not_owner" } });
    expect(tooLong).toEqual({ ok: false, error: { code: "enrolment_code_not_owner" } });
  });

  it("is any owner, not only the first", async () => {
    await world.given(boundByAda("bo"));

    const result = await world.issue(issue({ issuedBy: BO }), issuingAt(5_000));

    expect(result.ok && result.value.position).toBe("position-1");
  });

  it("is no one in a topology with no bindings", async () => {
    const unowned = enrolmentCodeWorld();
    try {
      await unowned.given(positionCreated("position-1"));

      expect(await unowned.issue(issue(), issuingAt(5_000))).toEqual({
        ok: false,
        error: { code: "enrolment_code_not_owner" },
      });
    } finally {
      unowned.dispose();
    }
  });

  it("is judged on the bindings of the topology the command names, so owning another topology does not do", async () => {
    await world.given(boundByAda("bo", "prod"));

    // Named as build, whose owner bo is not.
    expect(await world.issue(issue({ issuedBy: BO }), issuingAt(5_000))).toEqual({
      ok: false,
      error: { code: "enrolment_code_not_owner" },
    });
    // Named as prod, which bo owns: position-1 is not one of its positions, which is all bo learns.
    expect(
      await world.issue(
        issue({ commandId: command("as-prod"), issuedBy: BO, topology: made(topologyName("prod")) }),
        issuingAt(5_000),
      ),
    ).toEqual({ ok: false, error: { code: "position_unknown" } });
    expect(await world.log()).toHaveLength(3);
  });
});

describe("retrying an issue under the same command id", () => {
  const BO = { kind: "person", id: "bo" } as const;

  it("throws for another issuer, giving nothing of the code the first issued", async () => {
    await world.issue(issue(), issuingAt(5_000));
    // Bo is an owner at the retry, so is not refused as one who is not (#408) before the check of who it was for.
    await world.given(boOwner());

    await expect(world.issue(issue({ issuedBy: BO }), issuingAt(6_000))).rejects.toThrow(
      /Command id issue was handled for issuer ada, and sent again by bo/,
    );
    expect(await world.log()).toHaveLength(4);
  });

  it("refuses another issuer who does not own the topology, as a new command of theirs, appending nothing", async () => {
    await world.issue(issue(), issuingAt(5_000));
    const length = (await world.log()).length;

    const again = await world.issue(issue({ issuedBy: BO }), issuingAt(6_000));
    expect(again.ok ? undefined : again.error.code).toBe("enrolment_code_not_owner");
    expect(await world.log()).toHaveLength(length);
  });

  it("throws for another issuer, giving nothing of the refusal the first was given", async () => {
    // Ada, an owner, learns the position is unknown; bo, another owner, must not learn it by reusing her command id.
    await world.issue(issue({ position: made(positionId("position-2")) }), issuingAt(5_000));
    await world.given(boOwner());

    await expect(
      world.issue(issue({ position: made(positionId("position-2")), issuedBy: BO }), issuingAt(6_000)),
    ).rejects.toThrow(/Command id issue was handled for issuer ada, and sent again by bo/);
  });

  it("reads a stored refusal's issuer as a person's id, and throws on one that is not", async () => {
    await world.recordRefusal({
      commandId: command("stored"),
      commandName: "IssueEnrolmentCode",
      error: { code: "position_unknown", issuer: "ada" },
    });
    await world.recordRefusal({
      commandId: command("corrupt"),
      commandName: "IssueEnrolmentCode",
      error: { code: "position_unknown", issuer: "" },
    });

    expect(await world.issue(issue({ commandId: command("stored") }), issuingAt(6_000))).toEqual({
      ok: false,
      error: { code: "position_unknown" },
    });
    await expect(world.issue(issue({ commandId: command("corrupt") }), issuingAt(6_000))).rejects.toThrow(
      /The stored error of IssueEnrolmentCode does not parse/,
    );
  });

  it("gives the same issuer the same refusal, even once they have become an owner", async () => {
    const first = await world.issue(issue({ issuedBy: BO }), issuingAt(5_000));
    await world.given({
      ...firstOwnerBound("bo"),
      assertedBy: { kind: "person", id: "ada" },
      commandId: command("bind-bo"),
      payload: { person: "bo", role: "owner", boundBy: { kind: "person", id: "ada" } },
    });

    const again = await world.issue(issue({ issuedBy: BO }), issuingAt(6_000));

    expect([first, again]).toEqual([
      { ok: false, error: { code: "enrolment_code_not_owner" } },
      { ok: false, error: { code: "enrolment_code_not_owner" } },
    ]);
  });
});

describe("issuing with no credential key", () => {
  it("throws, naming the secret, and stores nothing: a fault in the host's set-up", async () => {
    const bare = enrolmentCodeWorld(new Map());
    try {
      await bare.given(positionCreated("position-1"), firstOwnerBound("ada"));

      await expect(bare.issue(issue(), issuingAt(5_000))).rejects.toThrow(
        /The host holds no secret named credential_key/,
      );
      expect((await bare.log()).map((event) => event.type)).toEqual(["PositionCreated", "RoleBound"]);
      expect(await bare.everyValue()).not.toContain("issue");
    } finally {
      bare.dispose();
    }
  });
});

// reportIn always names the code's own position, so these call redeem directly with a wrong one: without its
// checks, retirement could be judged on one position while the code binds another.
describe("deciding a redeem", () => {
  const at = <E extends object>(event: E, sequence: number) => ({
    ...event,
    streamVersion: 1,
    sequence,
    recordedAt: made(instant(500)),
  });
  const ONE = made(positionId("position-1"));
  const TWO = made(positionId("position-2"));
  const POSITION_ONE = Position.fromEvents([at(positionCreated("position-1"), 1)]);
  const POSITION_TWO = Position.fromEvents([at(positionCreated("position-2"), 1)]);
  const ISSUED = EnrolmentCode.fromEvents([at(issued("code-1"), 2)]);
  const NEVER = EnrolmentCode.fromEvents([]);
  const redeem = (position?: typeof ONE) => ({
    commandId: command("redeem"),
    code: made(enrolmentCodeId("code-1")),
    ...(position === undefined ? {} : { position }),
  });

  it("redeems an issued code read with its own position", () => {
    expect(ISSUED.redeem(redeem(ONE), { position: POSITION_ONE }, issuingAt(5_000)).ok).toBe(true);
  });

  it("refuses a code whose position drains as position_draining, since its session is handing over", () => {
    expect(ISSUED.redeem(redeem(ONE), { position: Position.fromEvents(drainingEvents()) }, issuingAt(5_000))).toEqual({
      ok: false,
      error: { code: "position_draining", enrolmentCode: "code-1" },
    });
  });

  it("refuses a code whose position drains as position_draining past its expiry too, since a new code would not help", () => {
    expect(
      ISSUED.redeem(redeem(ONE), { position: Position.fromEvents(drainingEvents()) }, issuingAt(800 + HOUR)),
    ).toEqual({ ok: false, error: { code: "position_draining", enrolmentCode: "code-1" } });
  });

  it("throws when the command names another position than the code was issued for", () => {
    expect(() => ISSUED.redeem(redeem(TWO), { position: POSITION_TWO }, issuingAt(5_000))).toThrow(
      /ReportIn names another position than code code-1 was issued for/,
    );
  });

  it("throws when an issued code is read with no position", () => {
    expect(() => ISSUED.redeem(redeem(ONE), { position: undefined }, issuingAt(5_000))).toThrow(
      /ReportIn names another position than code code-1 was issued for/,
    );
  });

  it("refuses a code never issued as invalid when nothing names a position", () => {
    expect(NEVER.redeem(redeem(), { position: undefined }, issuingAt(5_000))).toEqual({
      ok: false,
      error: { code: "enrolment_code_invalid", enrolmentCode: "code-1" },
    });
  });

  it("throws when the command names a position for a code never issued", () => {
    expect(() => NEVER.redeem(redeem(ONE), { position: undefined }, issuingAt(5_000))).toThrow(
      /ReportIn names a position for code code-1, which was never issued/,
    );
  });

  it("throws when a code never issued is read with a position", () => {
    expect(() => NEVER.redeem(redeem(), { position: POSITION_ONE }, issuingAt(5_000))).toThrow(
      /ReportIn names a position for code code-1, which was never issued/,
    );
  });
});

describe("deciding an issue", () => {
  const POSITION = Position.fromEvents([
    { ...positionCreated("position-1"), streamVersion: 1, sequence: 1, recordedAt: made(instant(500)) },
  ]);
  const CODE = made(enrolmentCodeId("code-1"));

  it("throws when the call context gives the id of a code already issued", async () => {
    await world.given(issued("code-1"));

    await expect(world.issue(issue(), issuingAt(5_000))).rejects.toThrow(
      /EnrolmentCode code-1 is already issued: the call context gave an id already in use/,
    );
    expect(await world.log()).toHaveLength(3);
  });

  it("throws when it would record an event its own schema refuses, such as an empty issuer id", () => {
    // Bindings naming the empty id as an owner, which a load would refuse, so the decision gets past the owner check.
    const bindings = RoleBindings.fromEvents([
      { ...firstOwnerBound(""), v: 2, streamVersion: 1, sequence: 2, recordedAt: made(instant(500)) },
    ]);
    const decide = () =>
      EnrolmentCode.fromEvents([]).issue(
        { ...issue({ issuedBy: { kind: "person", id: "" } }), code: CODE },
        { position: POSITION, bindings },
        issuingAt(5_000),
      );

    expect(decide).toThrow(/IssueEnrolmentCode decided an event its own schema refuses/);
  });

  describe("for a retired position", () => {
    const RETIRED = Position.fromEvents([
      { ...positionCreated("position-1"), streamVersion: 1, sequence: 1, recordedAt: made(instant(500)) },
      {
        type: "PositionRetired",
        v: 1,
        stream: { kind: "position", id: "position-1" },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(600)),
        commandId: command("reapply"),
        payload: { topologyVersion: 2 },
        streamVersion: 2,
        sequence: 4,
        recordedAt: made(instant(600)),
      },
    ]);
    const OWNED = RoleBindings.fromEvents([
      { ...firstOwnerBound("ada"), v: 2, streamVersion: 1, sequence: 2, recordedAt: made(instant(500)) },
    ]);

    it("refuses one of the topology named as position_retired, with the issuer", () => {
      expect(
        EnrolmentCode.fromEvents([]).issue(
          { ...issue(), code: CODE },
          { position: RETIRED, bindings: OWNED },
          issuingAt(5_000),
        ),
      ).toEqual({ ok: false, error: { code: "position_retired", issuer: "ada" } });
    });

    it("refuses one of another topology as unknown, as it does whatever the position's state", () => {
      expect(
        EnrolmentCode.fromEvents([]).issue(
          { ...issue({ topology: made(topologyName("prod")) }), code: CODE },
          { position: RETIRED, bindings: OWNED },
          issuingAt(5_000),
        ),
      ).toEqual({ ok: false, error: { code: "position_unknown", issuer: "ada" } });
    });
  });

  // Nothing writes a drain yet, so the position's is given: bound to its first session, then drained by an apply of
  // version 2 that no longer holds its key.
  describe("for a draining position", () => {
    const DRAINING = Position.fromEvents(drainingEvents());
    const OWNED = RoleBindings.fromEvents([
      { ...firstOwnerBound("ada"), v: 2, streamVersion: 1, sequence: 2, recordedAt: made(instant(500)) },
    ]);

    it("refuses one of the topology named as position_draining, since a code would bind a second session", () => {
      expect(
        EnrolmentCode.fromEvents([]).issue(
          { ...issue(), code: CODE },
          { position: DRAINING, bindings: OWNED },
          issuingAt(5_000),
        ),
      ).toEqual({ ok: false, error: { code: "position_draining", issuer: "ada" } });
    });

    it("refuses a person who is not an owner as not an owner first, so they learn nothing of the drain", () => {
      expect(
        EnrolmentCode.fromEvents([]).issue(
          { ...issue({ issuedBy: { kind: "person", id: "bob" } }), code: CODE },
          { position: DRAINING, bindings: OWNED },
          issuingAt(5_000),
        ),
      ).toEqual({ ok: false, error: { code: "enrolment_code_not_owner", issuer: "bob" } });
    });

    it("refuses one of another topology as unknown, as it does a retired one, so no fault tells the owner of it", () => {
      expect(
        EnrolmentCode.fromEvents([]).issue(
          { ...issue({ topology: made(topologyName("prod")) }), code: CODE },
          { position: DRAINING, bindings: OWNED },
          issuingAt(5_000),
        ),
      ).toEqual({ ok: false, error: { code: "position_unknown", issuer: "ada" } });
    });
  });
});

/** The events of position-1 created, bound to its first session, and drained by an apply of version 2. */
function drainingEvents() {
  const stored = (sequence: number) => ({
    streamVersion: sequence,
    sequence,
    recordedAt: made(instant(500 + sequence)),
  });
  const stream = { kind: "position", id: "position-1" } as const;
  return [
    { ...positionCreated("position-1"), ...stored(1) },
    {
      type: "SessionBound",
      v: 4,
      stream,
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(600)),
      commandId: command("report"),
      payload: {
        generation: 1,
        boundBy: { kind: "enrolment_code", id: made(enrolmentCodeId("code-0")) },
        charterVersion: 1,
      },
      ...stored(2),
    },
    {
      type: "PositionDrainApplied",
      v: 2,
      stream,
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(700)),
      commandId: command("reapply"),
      payload: { topologyVersion: 2, generation: 1 },
      ...stored(3),
    },
  ] as const;
}

describe("replaying a code's stream", () => {
  it("throws on a second EnrolmentCodeIssued", async () => {
    await world.given(issued("code-1"), issued("code-1", {}, command("again")));

    await expect(world.load(made(enrolmentCodeId("code-1")))).rejects.toThrow(
      /EnrolmentCodeIssued cannot follow a code that is issued, in enrolment-code\/code-1 at stream version 2/,
    );
  });

  it("throws on an event its schema refuses: an unknown key, a malformed position, a fractional time, an unknown version", async () => {
    const event = issued("code-1");
    const refused = [
      { ...event, payload: { ...event.payload, code: "code-1.00" } },
      { ...event, payload: { ...event.payload, position: "position 1" } },
      { ...event, payload: { ...event.payload, expiresAt: 1.5 } },
      { ...event, payload: { ...event.payload, issuedBy: { kind: "position", id: "position-1" } } },
      { ...event, v: 2 },
    ];
    for (const raw of refused) {
      const each = enrolmentCodeWorld();
      try {
        await each.given(raw);
        await expect(each.load(made(enrolmentCodeId("code-1")))).rejects.toThrow(
          /Event EnrolmentCodeIssued v[12] in enrolment-code\/code-1 at stream version 1 does not parse/,
        );
      } finally {
        each.dispose();
      }
    }
  });
});

describe("checking a code", () => {
  async function issuedText(on: EnrolmentCodeWorld = world): Promise<string> {
    const result = await on.issue(issue(), issuingAt(5_000));
    if (!result.ok) throw new Error(`Expected a code, got ${result.error.code}`);
    return result.value.text.reveal();
  }

  it("gives the id of a code that was issued", async () => {
    const text = await issuedText();

    expect(await world.check(text)).toEqual({ ok: true, value: "code-1" });
  });

  it("refuses a malformed text, an unknown id and a wrong code with the same error", async () => {
    const text = await issuedText();
    const key = await CredentialKey.fetch(
      new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, "a-credential-key-of-32-bytes-ok!"]])),
    );
    // Signed with the right key, so only the id is unknown.
    const unknown = (await key.sign("enrolment_code", "code-2")).reveal();
    const last = text.at(-1) === "0" ? "1" : "0";

    expect([
      await world.check("not a code"),
      await world.check(unknown),
      await world.check(`${text.slice(0, -1)}${last}`),
    ]).toEqual([INVALID, INVALID, INVALID]);
  });

  it("refuses a code made with another key, for the same id in the same state", async () => {
    const other = enrolmentCodeWorld(new Map([["credential_key", "another-key-also-32-bytes-long!!"]]));
    try {
      await other.given(positionCreated("position-1"), firstOwnerBound("ada"));
      const foreign = await issuedText(other);
      await issuedText();

      expect(await world.check(foreign)).toEqual(INVALID);
    } finally {
      other.dispose();
    }
  });

  it("throws, naming the secret, when the host holds no credential key", async () => {
    const text = await issuedText();
    const bare = enrolmentCodeWorld(new Map());
    try {
      await expect(bare.check(text)).rejects.toThrow(/The host holds no secret named credential_key/);
    } finally {
      bare.dispose();
    }
  });
});

/** Bo bound as a second owner of build by ada, at stream version 2. */
function boOwner(): RoleBound {
  return {
    ...firstOwnerBound("bo"),
    assertedBy: { kind: "person", id: "ada" },
    commandId: command("bind-bo"),
    payload: { person: "bo", role: "owner", boundBy: { kind: "person", id: "ada" } },
  };
}
