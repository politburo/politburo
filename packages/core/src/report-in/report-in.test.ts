import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  KEY,
  positionCreated,
  topologyApplied,
} from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { readEventFixture } from "../../test-support/fixtures/event-fixtures.ts";
import { command, firstOwnerBound, made, noNewIds } from "../../test-support/topology/topology-world.ts";
import { buildCharter } from "../charter/charter.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "../credential/credential.ts";
import type { EnrolmentCodeIssued } from "../enrolment-code/enrolment-code.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent } from "../event/event.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { parseTeamPath, roleName, topologyName } from "../topology-document/topology-names.ts";

// Given an applied topology, a position it created and a code issued for it,
// when ReportIn with a text, then the events, the answer or the error.

let world: EnrolmentCodeWorld;
let text: string;
beforeEach(async () => {
  world = enrolmentCodeWorld();
  await world.given(topologyApplied(), positionCreated("position-1"), firstOwnerBound("ada"));
  text = await issue("issue");
});
afterEach(() => world.dispose());

const ISSUED_AT = 5_000;
const HOUR = 3_600_000;
const EXPIRES_AT = ISSUED_AT + HOUR;
const INVALID = { ok: false, error: { code: "enrolment_code_invalid" } };

/** Issues a code for position-1, lasting an hour from {@link ISSUED_AT}, and gives its text. */
async function issue(commandId: string, on: EnrolmentCodeWorld = world): Promise<string> {
  const issued = await on.issue(
    {
      commandId: command(commandId),
      topology: made(topologyName("build")),
      position: made(positionId("position-1")),
      issuedBy: { kind: "person", id: "ada" },
    },
    { now: made(instant(ISSUED_AT)), newId: () => `code-${commandId}` },
  );
  if (!issued.ok) throw new Error(`Expected a code, got ${issued.error.code}`);
  return issued.value.text.reveal();
}

function reportIn(code: string, milliseconds: number, commandId = "report") {
  return world.reportIn({ commandId: command(commandId), code }, noNewIds(milliseconds));
}

describe("reporting in with an issued code", () => {
  it("appends EnrolmentCodeRedeemed in the code's stream, asserted by the control plane", async () => {
    await reportIn(text, 6_000);

    expect((await world.log()).slice(4, 5)).toEqual([
      {
        type: "EnrolmentCodeRedeemed",
        v: 1,
        stream: { kind: "enrolment-code", id: "code-issue" },
        streamVersion: 2,
        sequence: 5,
        assertedBy: { kind: "control_plane" },
        occurredAt: 6_000,
        recordedAt: 6_000,
        commandId: "report",
        payload: { position: "position-1" },
      },
    ]);
  });

  it("leaves the code loadable as redeemed, keeping what its issue recorded", async () => {
    await reportIn(text, 6_000);

    const loaded = await world.load(made(enrolmentCodeId("code-issue")));
    expect(loaded.model.state).toEqual({
      status: "redeemed",
      position: "position-1",
      expiresAt: EXPIRES_AT,
      issuedBy: { kind: "person", id: "ada" },
    });
    expect(loaded.version).toBe(2);
  });

  it("binds the session after the redemption, in the same command: SessionBound, generation 1, with the code and the charter version", async () => {
    const result = await reportIn(text, 6_000);

    const bound = {
      type: "SessionBound",
      v: 4,
      stream: { kind: "position", id: "position-1" },
      streamVersion: 2,
      sequence: 6,
      assertedBy: { kind: "control_plane" },
      occurredAt: 6_000,
      recordedAt: 6_000,
      commandId: "report",
      payload: { generation: 1, boundBy: { kind: "enrolment_code", id: "code-issue" }, charterVersion: 1 },
    };
    expect((await world.log()).slice(5)).toEqual([bound]);
    expect(result.ok).toBe(true);
  });

  it("leaves the position bound to the session, keeping what its creation recorded", async () => {
    await reportIn(text, 6_000);

    const loaded = await world.loadPosition(made(positionId("position-1")));
    expect(loaded.model.state).toEqual({
      status: "bound",
      topology: "build",
      topologyVersion: 1,
      key: "payments/lead",
      team: "payments",
      role: "lead",
      origin: { kind: "apply" },
      session: {
        generation: 1,
        boundBy: { kind: "enrolment_code", id: "code-issue" },
        charterVersion: 1,
        boundAt: 6000,
        bindingPlace: { sequence: 6 },
      },
    });
  });

  it("returns the position's id, key, team, role and generation, and a session token", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    const { token, charters: _charters, mailboxToken: _mailboxToken, mail: _mail, ...rest } = result.value;
    expect(rest).toEqual({
      position: "position-1",
      key: "payments/lead",
      team: "payments",
      role: "lead",
      generation: 1,
    });
    expect(String(token)).toBe("redacted");
  });

  it("gives as the token the position's id, the generation and an HMAC over both as a session token", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const expected = (await key.sign("session_token", "position-1.1")).reveal();
    expect(result.value.token.reveal()).toMatch(/^position-1\.1\.[0-9a-f]{64}$/);
    expect(result.value.token.reveal()).toBe(expected);
    // Not the enrolment code's code over the same subject: the kind is covered.
    expect(result.value.token.reveal()).not.toBe((await key.sign("enrolment_code", "position-1.1")).reveal());
  });

  it("stores no token, and no part of its code, in any table", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    const token = result.value.token.reveal();
    const code = token.slice(token.lastIndexOf(".") + 1);
    const values = await world.everyValue();
    // The search can find what it looks for: the binding's code id is stored, in the log.
    expect(values.some((value) => typeof value === "string" && value.includes("code-issue"))).toBe(true);
    for (const secret of [token, code, code.slice(0, 16), code.slice(-16)]) {
      expect(values.filter((value) => typeof value === "string" && value.includes(secret))).toEqual([]);
    }
  });
});

describe("the charter a report-in returns", () => {
  const membership = { team: made(parseTeamPath("payments")), role: made(roleName("lead")) };

  it("is one charter, the position's, built from the applied topology's grant set", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    expect(result.value.charters).toEqual([buildCharter(topologyApplied().payload, membership)]);
    expect(
      result.value.charters.map(({ topology, version, team, role }) => ({ topology, version, team, role })),
    ).toEqual([{ topology: "build", version: 1, team: "payments", role: "lead" }]);
  });

  it("has the version the binding records", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    const [bound] = (await world.log()).filter((event) => event.type === "SessionBound");
    expect(bound?.payload).toMatchObject({ charterVersion: 1 });
    expect(result.value.charters.map((charter) => charter.version)).toEqual([1]);
  });

  it("is built from the version of the topology its position belongs to", async () => {
    const later = enrolmentCodeWorld();
    try {
      const applied = topologyApplied();
      await later.given(
        applied,
        {
          ...applied,
          commandId: command("again"),
          payload: { ...applied.payload, version: 2, added: [], kept: applied.payload.added },
        },
        positionCreated("position-1"),
        {
          type: "PositionVersionApplied",
          v: 1,
          stream: { kind: "position", id: "position-1" },
          assertedBy: { kind: "control_plane" },
          occurredAt: made(instant(5_500)),
          commandId: command("again"),
          payload: { topologyVersion: 2 },
        },
        firstOwnerBound("ada"),
      );
      const code = await issue("issue", later);

      const result = await later.reportIn({ commandId: command("report"), code }, noNewIds(6_000));

      expect(result.ok && result.value.charters.map((charter) => charter.version)).toEqual([2]);
    } finally {
      later.dispose();
    }
  });

  it("is the same again when the report-in is retried", async () => {
    const first = await reportIn(text, 6_000);

    const again = await reportIn(text, 7_000);

    if (!first.ok || !again.ok) throw new Error("Expected both to give an answer");
    expect(again.value.charters).toEqual(first.value.charters);
    expect(again.value.charters.map((charter) => charter.text)).toEqual(
      first.value.charters.map((charter) => charter.text),
    );
  });

  const session = { position: made(positionId("position-1")), generation: 1 };
  const fetch = (id: string) => world.fetchCharter({ ...session, commandId: command(id) }, noNewIds(6000));
  // The bindings and handovers have the same occurredAt. Only the workspace sequence orders them.
  const binder = { kind: "person", id: topologyApplied().payload.appliedBy.id } as const;
  const admin = {
    ...firstOwnerBound("holder"),
    v: 2,
    commandId: command("bind-admin"),
    occurredAt: made(instant(6000)),
    assertedBy: binder,
    payload: { person: "holder", role: "admin", boundBy: binder },
  } as const;

  it("tells a session that only reported in about the first admin, without changing a retry", async () => {
    const first = made(await reportIn(text, 6000));
    expect(first.charters[0]?.text).not.toContain("admins");
    expect(await world.charterChanged(session)).toBe(false);
    await world.given(firstOwnerBound("other", "elsewhere"), {
      ...admin,
      stream: { ...admin.stream, id: "elsewhere" },
    });
    expect(await world.charterChanged(session)).toBe(false);
    await world.given(admin);
    expect(await world.charterChanged(session)).toBe(true);
    expect(made(await reportIn(text, 6000)).charters).toEqual(first.charters);
    expect(await world.charterChanged(session)).toBe(true);

    const later = made(await reportIn(await issue("next"), 6000, "next-report"));
    expect(later.charters[0]?.directedByPeople).toEqual(["admin", "owner"]);
    expect(await world.charterChanged({ ...session, generation: 2 })).toBe(false);
    expect(made(await reportIn(text, 6000)).charters).toEqual(first.charters);
  });

  it("judges a new session by its binding even if the previous session fetched before the first admin", async () => {
    made(await reportIn(text, 6000));
    made(await fetch("early"));
    await world.given(admin);
    const next = made(await reportIn(await issue("next"), 6000, "next-report"));
    expect(next.charters[0]?.directedByPeople).toEqual(["admin", "owner"]);
    expect(await world.charterChanged({ ...session, generation: 2 })).toBe(false);
  });

  it("keeps the replaced session's original charter when the next session fetches after the first admin", async () => {
    const original = made(await reportIn(text, 6000));
    made(await reportIn(await issue("next"), 6000, "next-report"));
    await world.given(admin);
    const next = made(
      await world.fetchCharter({ ...session, generation: 2, commandId: command("later") }, noNewIds(6000)),
    );
    expect(next.charters[0]?.directedByPeople).toEqual(["admin", "owner"]);
    expect(made(await reportIn(text, 6000)).charters).toEqual(original.charters);
  });

  it("tells until a fresh handover, even at one version, and keeps naming admins after the last leaves", async () => {
    const first = made(await reportIn(text, 6000));
    const before = made(await fetch("before"));
    expect(before.charters).toEqual(first.charters);
    await world.given(admin);
    expect(await world.charterChanged(session)).toBe(true);
    expect(made(await fetch("before"))).toEqual(before);
    expect(await world.charterChanged(session)).toBe(true);

    const after = made(await fetch("after"));
    expect(after.version).toBe(before.version);
    expect(after.charters[0]).toMatchObject({
      directedByPeople: ["admin", "owner"],
      messagedOnlyByPeople: [],
      mayMessagePeople: ["admin", "owner"],
      mayDirectPeople: [],
    });
    expect(after.charters[0]?.text).toContain(
      "Which people may direct you: the admins of this topology, the owners of this topology.",
    );
    expect(after.charters[0]?.text).toContain(
      "Which people you may message, to escalate to a person: the admins of this topology, the owners of this topology.",
    );
    expect(await world.charterChanged(session)).toBe(false);
    expect(made(await fetch("before"))).toEqual(before);
    expect(made(await reportIn(text, 6000)).charters).toEqual(after.charters);
    await world.given({
      ...admin,
      type: "RoleUnbound",
      commandId: command("unbind-admin"),
      payload: { person: "holder", role: "admin", unboundBy: binder },
    });
    expect(await world.charterChanged(session)).toBe(false);
    const unbound = made(await fetch("unbound"));
    expect(unbound.handoverSequence).toBeGreaterThan(after.handoverSequence);
    expect(unbound).toEqual({ ...after, handoverSequence: unbound.handoverSequence });
    await world.given({ ...admin, commandId: command("bind-again") });
    expect(await world.charterChanged(session)).toBe(false);
    expect(made(await fetch("after"))).toEqual(after);
    expect((await world.log()).map(({ type }) => type).slice(6)).toEqual([
      "CharterHandedOver",
      "RoleBound",
      "CharterHandedOver",
      "RoleUnbound",
      "CharterHandedOver",
      "RoleBound",
    ]);
  });

  it("is stored nowhere: its text is in no table", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    const [charter] = result.value.charters;
    if (charter === undefined) throw new Error("Expected a charter");
    const values = await world.everyValue();
    expect(values.filter((value) => typeof value === "string" && value.includes("Role charter"))).toEqual([]);
    expect(values.filter((value) => typeof value === "string" && value.includes(charter.text))).toEqual([]);
  });

  it("is the charter it was first given when retried after the topology applied another version", async () => {
    const first = await reportIn(text, 6_000);
    // The second version is given with an empty grant set, so it would make
    // another charter, to show which one is built.
    const applied = topologyApplied();
    await world.given({
      ...applied,
      commandId: command("again"),
      payload: { ...applied.payload, version: 2, grants: [], added: [], kept: applied.payload.added },
    });

    const again = await reportIn(text, 7_000);

    if (!first.ok || !again.ok) throw new Error("Expected both to give an answer");
    expect(again.value.charters.map((charter) => charter.version)).toEqual([1]);
    expect(again.value.charters.map((charter) => charter.text)).toEqual(
      first.value.charters.map((charter) => charter.text),
    );
    const latest = buildCharter({ ...applied.payload, version: 2, grants: [] }, membership);
    expect(again.value.charters.map((charter) => charter.text)).not.toEqual([latest.text]);
  });

  /** A second version of the topology, with no grants so its charter differs, and position-1 carried to it. */
  async function secondVersion(): Promise<void> {
    const applied = topologyApplied();
    await world.given(
      {
        ...applied,
        commandId: command("again"),
        payload: { ...applied.payload, version: 2, grants: [], added: [], kept: applied.payload.added },
      },
      {
        type: "PositionVersionApplied",
        v: 1,
        stream: { kind: "position", id: "position-1" },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(6_500)),
        commandId: command("again"),
        payload: { topologyVersion: 2 },
      },
    );
  }

  it("is the charter last handed over to the binding when retried after a later one was handed over", async () => {
    await reportIn(text, 6_000);
    await secondVersion();
    await world.given({
      type: "CharterHandedOver",
      v: 1,
      stream: { kind: "position", id: "position-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(6_600)),
      commandId: command("charter"),
      payload: { generation: 1, charterVersion: 2 },
    });
    const before = (await world.log()).length;

    const again = await reportIn(text, 7_000);

    if (!again.ok) throw new Error(`Expected the stored report-in, got ${again.error.code}`);
    const latest = buildCharter({ ...topologyApplied().payload, version: 2, grants: [] }, membership);
    expect(again.value.charters.map((charter) => [charter.version, charter.text])).toEqual([[2, latest.text]]);
    // A replay: nothing more is written.
    expect(await world.log()).toHaveLength(before);
  });

  it("is the binding's own charter when retried after a later binding, whatever that binding was given", async () => {
    const first = await reportIn(text, 6_000);
    await secondVersion();
    const later = await reportIn(await issue("again"), 6_700, "later");

    const again = await reportIn(text, 7_000);

    if (!first.ok || !later.ok || !again.ok) throw new Error("Expected every report-in to give an answer");
    expect(later.value.charters.map((charter) => charter.version)).toEqual([2]);
    expect(again.value.generation).toBe(1);
    expect(again.value.charters.map((charter) => [charter.version, charter.text])).toEqual(
      first.value.charters.map((charter) => [charter.version, charter.text]),
    );
  });

  it("throws, after the binding is stored, when the binding records a version the topology never applied", async () => {
    // Only a bug or corruption puts a position past every version its
    // topology applied.
    const ahead = enrolmentCodeWorld();
    try {
      await ahead.given(
        topologyApplied(),
        { ...positionCreated("position-1"), payload: { ...positionCreated("position-1").payload, topologyVersion: 2 } },
        firstOwnerBound("ada"),
      );
      const code = await issue("issue", ahead);

      await expect(ahead.reportIn({ commandId: command("report"), code }, noNewIds(6_000))).rejects.toThrow(
        /Topology build never applied version 2, which was handed over to the binding as its charter version/,
      );
      expect((await ahead.log()).map((event) => event.type).at(-1)).toBe("SessionBound");
    } finally {
      ahead.dispose();
    }
  });

  it("throws when the position's topology was never applied, which only a bug allows", async () => {
    const bare = enrolmentCodeWorld();
    try {
      await bare.given(positionCreated("position-1"), firstOwnerBound("ada"));
      const code = await issue("issue", bare);

      await expect(bare.reportIn({ commandId: command("report"), code }, noNewIds(6_000))).rejects.toThrow(
        /A session was bound to a position of a topology never applied, at charter version 1/,
      );
    } finally {
      bare.dispose();
    }
  });

  it("is none on a retry of a report-in whose binding was recorded as version 1, which gave no charter", async () => {
    const earlier = enrolmentCodeWorld();
    try {
      // As a report-in made before charters left it: the code's issue and
      // redemption, the version 1 binding, and the stored outcome of the
      // command, its redemption and binding.
      const issued = readEventFixture("EnrolmentCodeIssued", 1);
      const redeemed = readEventFixture("EnrolmentCodeRedeemed", 1);
      const bound = readEventFixture("SessionBound", 1);
      await earlier.given(topologyApplied(), positionCreated("position-1"));
      for (const each of [issued, redeemed, bound]) {
        const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
        await earlier.record([event], recordedAt);
      }
      await earlier.recordOutcome({ commandId: bound.commandId, commandName: "ReportIn", first: 4, last: 5 });
      const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
      const code = (await key.sign("enrolment_code", issued.stream.id)).reveal();

      const result = await earlier.reportIn({ commandId: bound.commandId, code }, noNewIds(9_000));

      if (!result.ok) throw new Error(`Expected the stored report-in, got ${result.error.code}`);
      expect(result.value.charters).toEqual([]);
      expect(result.value.generation).toBe(1);
      expect(await earlier.log()).toHaveLength(5);
    } finally {
      earlier.dispose();
    }
  });
  it("is the charter handed over since, on a retry of a report-in whose binding was recorded as version 1", async () => {
    const earlier = enrolmentCodeWorld();
    try {
      // As a report-in made before charters left it: the code's issue and
      // redemption, the version 1 binding, and the stored outcome of the
      // command, its redemption and binding.
      const issued = readEventFixture("EnrolmentCodeIssued", 1);
      const redeemed = readEventFixture("EnrolmentCodeRedeemed", 1);
      const bound = readEventFixture("SessionBound", 1);
      await earlier.given(topologyApplied(), positionCreated("position-1"));
      for (const each of [issued, redeemed, bound]) {
        const { streamVersion: _version, sequence: _sequence, recordedAt, ...event } = each;
        await earlier.record([event], recordedAt);
      }
      await earlier.recordOutcome({ commandId: bound.commandId, commandName: "ReportIn", first: 4, last: 5 });
      // A fetch of the charter since, which a version 1 binding may make like any other.
      await earlier.given({
        type: "CharterHandedOver",
        v: 1,
        stream: { kind: "position", id: "position-1" },
        assertedBy: { kind: "control_plane" },
        occurredAt: made(instant(8_000)),
        commandId: command("charter"),
        payload: { generation: 1, charterVersion: 1 },
      });
      const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
      const code = (await key.sign("enrolment_code", issued.stream.id)).reveal();

      const result = await earlier.reportIn({ commandId: bound.commandId, code }, noNewIds(9_000));

      if (!result.ok) throw new Error(`Expected the stored report-in, got ${result.error.code}`);
      expect(result.value.charters.map((each) => [each.topology, each.version])).toEqual([["build", 1]]);
      expect(result.value.generation).toBe(1);
      expect(await earlier.log()).toHaveLength(6);
    } finally {
      earlier.dispose();
    }
  });
});

describe("a second report-in for the same position", () => {
  it("replaces the binding: SessionBound with generation 2 and the second code", async () => {
    const second = await issue("again");
    await reportIn(text, 6_000, "first");

    const result = await reportIn(second, 7_000, "second");

    expect(result.ok && result.value.generation).toBe(2);
    const bindings = (await world.log()).filter((event) => event.type === "SessionBound");
    expect(bindings.map((event) => event.payload)).toEqual([
      { generation: 1, boundBy: { kind: "enrolment_code", id: "code-issue" }, charterVersion: 1 },
      { generation: 2, boundBy: { kind: "enrolment_code", id: "code-again" }, charterVersion: 1 },
    ]);
    const { state } = (await world.loadPosition(made(positionId("position-1")))).model;
    expect(state.status === "bound" && state.session).toEqual({
      generation: 2,
      boundBy: { kind: "enrolment_code", id: "code-again" },
      boundAt: 7000,
      bindingPlace: { sequence: 9, previous: { sequence: 7 } },
      charterVersion: 1,
    });
  });

  it("gives a token of its own generation", async () => {
    const second = await issue("again");
    const first = await reportIn(text, 6_000, "first");

    const again = await reportIn(second, 7_000, "second");

    if (!first.ok || !again.ok) throw new Error("Expected both report-ins to bind");
    expect(again.value.token.reveal()).toMatch(/^position-1\.2\./);
    expect(again.value.token.reveal()).not.toBe(first.value.token.reveal());
  });
});

describe("a code issued for a position whose stream holds nothing", () => {
  it("throws, keeping nothing of the report-in: the code finds no position, which only a bug allows", async () => {
    const each = enrolmentCodeWorld();
    try {
      const orphan: EnrolmentCodeIssued = {
        type: "EnrolmentCodeIssued",
        v: 1,
        stream: { kind: "enrolment-code", id: "code-1" },
        assertedBy: { kind: "person", id: "ada" },
        occurredAt: made(instant(800)),
        commandId: command("earlier"),
        payload: {
          position: made(positionId("position-9")),
          expiresAt: made(instant(800 + HOUR)),
          issuedBy: { kind: "person", id: "ada" },
        },
      };
      await each.given(orphan);
      const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
      const code = (await key.sign("enrolment_code", "code-1")).reveal();

      await expect(each.reportIn({ commandId: command("report"), code }, noNewIds(900))).rejects.toThrow(
        /Code code-1 was issued for position position-9, which is absent/,
      );
      expect(await each.log()).toHaveLength(1);
      expect(await each.everyValue()).not.toContain("report");
    } finally {
      each.dispose();
    }
  });
});

describe("a code that is not one this workspace issued", () => {
  it("is refused with enrolment_code_invalid, before anything is handled or stored", async () => {
    const last = text.at(-1) === "0" ? "1" : "0";

    expect([
      await reportIn("not a code", 6_000, "malformed"),
      await reportIn(`${text.slice(0, -1)}${last}`, 6_000, "tampered"),
    ]).toEqual([INVALID, INVALID]);
    expect(await world.log()).toHaveLength(4);
    const values = await world.everyValue();
    expect(values).not.toContain("malformed");
    expect(values).not.toContain("tampered");
  });

  it("is refused with enrolment_code_invalid when its code is right but no code of its id was issued", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const unknown = (await key.sign("enrolment_code", "code-unknown")).reveal();

    expect(await reportIn(unknown, 6_000)).toEqual(INVALID);
    expect(await world.log()).toHaveLength(4);
  });

  it("is refused when it was made with another workspace's key", async () => {
    const other = enrolmentCodeWorld(new Map([[CREDENTIAL_KEY_NAME, "another-key-also-32-bytes-long!!"]]));
    try {
      await other.given(topologyApplied(), positionCreated("position-1"), firstOwnerBound("ada"));
      const foreign = await issue("issue", other);

      expect(await reportIn(foreign, 6_000)).toEqual(INVALID);
    } finally {
      other.dispose();
    }
  });
});

describe("a code already redeemed", () => {
  it("is refused with enrolment_code_used, appending nothing", async () => {
    await reportIn(text, 6_000, "first");

    const again = await reportIn(text, 7_000, "second");

    expect(again).toEqual({ ok: false, error: { code: "enrolment_code_used" } });
    expect((await world.log()).map((event) => event.type)).toEqual([
      "TopologyApplied",
      "PositionCreated",
      "RoleBound",
      "EnrolmentCodeIssued",
      "EnrolmentCodeRedeemed",
      "SessionBound",
    ]);
  });

  it("is told it was used, not that it expired, once it is both", async () => {
    await reportIn(text, 6_000, "first");

    expect(await reportIn(text, EXPIRES_AT + 1, "second")).toEqual({
      ok: false,
      error: { code: "enrolment_code_used" },
    });
  });
});

describe("a code issued for a position an apply retired since", () => {
  beforeEach(async () => {
    await world.given({
      type: "PositionRetired",
      v: 1,
      stream: { kind: "position", id: "position-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(5_500)),
      commandId: command("reapply"),
      payload: { topologyVersion: 2 },
    });
  });

  it("is refused with enrolment_code_position_retired, appending nothing and binding no session", async () => {
    const before = await world.log();

    expect(await reportIn(text, 6_000)).toEqual({
      ok: false,
      error: { code: "enrolment_code_position_retired" },
    });
    expect(await world.log()).toEqual(before);
  });

  it("is told it is retired, not that it expired, once it is both", async () => {
    expect(await reportIn(text, EXPIRES_AT + 1)).toEqual({
      ok: false,
      error: { code: "enrolment_code_position_retired" },
    });
  });

  it("gives the same refusal on a retry", async () => {
    const first = await reportIn(text, 6_000);

    expect(await reportIn(text, 7_000)).toEqual(first);
  });
});

describe("the expiry of a code", () => {
  async function at(milliseconds: number): Promise<unknown> {
    const result = await reportIn(text, milliseconds, `report-${milliseconds}`);
    return result.ok ? "redeemed" : result.error.code;
  }

  it("accepts the code a millisecond before its expiry", async () => {
    expect(await at(EXPIRES_AT - 1)).toBe("redeemed");
  });

  it("refuses the code at its expiry instant, and a millisecond after, appending nothing", async () => {
    expect(await at(EXPIRES_AT)).toBe("enrolment_code_expired");
    expect(await at(EXPIRES_AT + 1)).toBe("enrolment_code_expired");
    expect(await world.log()).toHaveLength(4);
  });
});

describe("retrying a report-in", () => {
  it("gives the same answer and token with the same command id and code, binding nothing again, even past the expiry", async () => {
    const first = await reportIn(text, 6_000);

    const again = await reportIn(text, EXPIRES_AT + 1);

    if (!first.ok || !again.ok) throw new Error("Expected both to give an answer");
    // A Secret's value is private, so toEqual alone would call two different
    // tokens equal. The mailbox token is computed from each call's time.
    const { mailboxToken: _firstMailbox, ...firstRest } = first.value;
    const { mailboxToken: _againMailbox, ...againRest } = again.value;
    expect({ ...againRest, token: again.value.token.reveal() }).toEqual({
      ...firstRest,
      token: first.value.token.reveal(),
    });
    expect(await world.log()).toHaveLength(6);
  });

  it("gives the same answer and token once the position drains, binding nothing again", async () => {
    const first = await reportIn(text, 6_000);
    // The fold reads only the drain's version number, so no later topology needs to apply for the position to drain.
    await world.given({
      type: "PositionDrainApplied",
      v: 2,
      stream: { kind: "position", id: "position-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(6_500)),
      commandId: command("drain"),
      payload: { topologyVersion: 2, generation: 1 },
    });
    const before = (await world.log()).length;

    const again = await reportIn(text, 7_000);

    if (!first.ok || !again.ok) throw new Error("Expected both to give an answer");
    // A Secret's value is private, so toEqual alone would call two different
    // tokens equal. The mailbox token is computed from each call's time.
    const { mailboxToken: _firstMailbox, ...firstRest } = first.value;
    const { mailboxToken: _againMailbox, ...againRest } = again.value;
    expect({ ...againRest, token: again.value.token.reveal() }).toEqual({
      ...firstRest,
      token: first.value.token.reveal(),
    });
    expect(await world.log()).toHaveLength(before);
  });

  it("gives the same refusal with the same command id and code, even once the refusal no longer holds", async () => {
    const first = await reportIn(text, EXPIRES_AT, "late");

    const again = await reportIn(text, 6_000, "late");

    expect([first, again]).toEqual([
      { ok: false, error: { code: "enrolment_code_expired" } },
      { ok: false, error: { code: "enrolment_code_expired" } },
    ]);
    expect(await world.log()).toHaveLength(4);
  });

  it("throws when a refused command id comes again with another code, giving nothing of the first refusal", async () => {
    const other = await issue("other");
    await reportIn(text, EXPIRES_AT, "late");

    await expect(reportIn(other, 6_000, "late")).rejects.toThrow(
      /Command id late was handled for enrolment code code-issue, and sent again with code code-other/,
    );
    expect((await world.load(made(enrolmentCodeId("code-other")))).model.state.status).toBe("issued");
  });

  it("throws when the same command id comes with another code, giving nothing of the first", async () => {
    const other = await issue("other");
    await reportIn(text, 6_000);

    await expect(reportIn(other, 7_000)).rejects.toThrow(
      /Command id report was handled for enrolment code code-issue, and sent again with code code-other/,
    );
    expect((await world.load(made(enrolmentCodeId("code-other")))).model.state.status).toBe("issued");
  });
});

describe("reporting in with no credential key", () => {
  it("throws, naming the secret, and stores nothing", async () => {
    const bare = enrolmentCodeWorld(new Map());
    try {
      await bare.given(topologyApplied(), positionCreated("position-1"));

      await expect(bare.reportIn({ commandId: command("report"), code: text }, noNewIds(6_000))).rejects.toThrow(
        /The host holds no secret named credential_key/,
      );
      expect(await bare.log()).toHaveLength(2);
      expect(await bare.everyValue()).not.toContain("report");
    } finally {
      bare.dispose();
    }
  });
});

describe("replaying a code's stream with its redemption", () => {
  /** An event as an earlier command would have recorded it. */
  function issued(): EnrolmentCodeIssued {
    return {
      type: "EnrolmentCodeIssued",
      v: 1,
      stream: { kind: "enrolment-code", id: "code-1" },
      assertedBy: { kind: "person", id: "ada" },
      occurredAt: made(instant(800)),
      commandId: command("earlier"),
      payload: {
        position: made(positionId("position-1")),
        expiresAt: made(instant(800 + HOUR)),
        issuedBy: { kind: "person", id: "ada" },
      },
    };
  }

  function redeemed(position = "position-1", commandId = "redeem") {
    return {
      type: "EnrolmentCodeRedeemed",
      v: 1,
      stream: { kind: "enrolment-code", id: "code-1" },
      assertedBy: { kind: "control_plane" },
      occurredAt: made(instant(900)),
      commandId: command(commandId),
      payload: { position },
    } as const;
  }

  async function loading(...events: readonly NewEvent[]): Promise<unknown> {
    const each = enrolmentCodeWorld();
    try {
      await each.given(...events);
      return await each.load(made(enrolmentCodeId("code-1")));
    } finally {
      each.dispose();
    }
  }

  it("throws on a redemption of a code never issued", async () => {
    await expect(loading(redeemed())).rejects.toThrow(
      /EnrolmentCodeRedeemed cannot follow a code that is absent, in enrolment-code\/code-1 at stream version 1/,
    );
  });

  it("throws on a second redemption", async () => {
    await expect(loading(issued(), redeemed(), redeemed("position-1", "again"))).rejects.toThrow(
      /EnrolmentCodeRedeemed cannot follow a code that is redeemed, in enrolment-code\/code-1 at stream version 3/,
    );
  });

  it("throws on an issue after a redemption", async () => {
    await expect(loading(issued(), redeemed(), { ...issued(), commandId: command("again") })).rejects.toThrow(
      /EnrolmentCodeIssued cannot follow a code that is redeemed, in enrolment-code\/code-1 at stream version 3/,
    );
  });

  it("throws on a redemption that names another position than the issue", async () => {
    await expect(loading(issued(), redeemed("position-2"))).rejects.toThrow(
      /EnrolmentCodeRedeemed names position position-2, but the code was issued for position-1/,
    );
  });

  it("throws on a redemption its schema refuses: an unknown key, a malformed position, an unknown version", async () => {
    const refused = [
      { ...redeemed(), payload: { position: "position-1", generation: 1 } },
      { ...redeemed(), payload: { position: "position 1" } },
      { ...redeemed(), v: 2 },
    ];
    for (const raw of refused) {
      await expect(loading(issued(), raw)).rejects.toThrow(
        /Event EnrolmentCodeRedeemed v[12] in enrolment-code\/code-1 at stream version 2 does not parse/,
      );
    }
  });
});
