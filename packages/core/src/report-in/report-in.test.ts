import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  KEY,
  positionCreated,
} from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { command, made, noNewIds } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "../credential/credential.ts";
import type { EnrolmentCodeIssued } from "../enrolment-code/enrolment-code.ts";
import { enrolmentCodeId } from "../enrolment-code-id/enrolment-code-id.ts";
import type { NewEvent } from "../event/event.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";

// Given a position and a code issued for it, when ReportIn with a text, then
// the events, the answer or the error.

let world: EnrolmentCodeWorld;
let text: string;
beforeEach(async () => {
  world = enrolmentCodeWorld();
  await world.given(positionCreated("position-1"));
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

    expect((await world.log()).slice(2, 3)).toEqual([
      {
        type: "EnrolmentCodeRedeemed",
        v: 1,
        stream: { kind: "enrolment-code", id: "code-issue" },
        streamVersion: 2,
        sequence: 3,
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
      v: 2,
      stream: { kind: "position", id: "position-1" },
      streamVersion: 2,
      sequence: 4,
      assertedBy: { kind: "control_plane" },
      occurredAt: 6_000,
      recordedAt: 6_000,
      commandId: "report",
      payload: { generation: 1, enrolmentCode: "code-issue", charterVersion: 1 },
    };
    expect((await world.log()).slice(3)).toEqual([bound]);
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
      session: { generation: 1, enrolmentCode: "code-issue", charterVersion: 1 },
    });
  });

  it("returns the position's id, key, team, role and generation, and a session token", async () => {
    const result = await reportIn(text, 6_000);

    if (!result.ok) throw new Error(`Expected a report-in, got ${result.error.code}`);
    const { token, ...rest } = result.value;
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

describe("a second report-in for the same position", () => {
  it("replaces the binding: SessionBound with generation 2 and the second code", async () => {
    const second = await issue("again");
    await reportIn(text, 6_000, "first");

    const result = await reportIn(second, 7_000, "second");

    expect(result.ok && result.value.generation).toBe(2);
    const bindings = (await world.log()).filter((event) => event.type === "SessionBound");
    expect(bindings.map((event) => event.payload)).toEqual([
      { generation: 1, enrolmentCode: "code-issue", charterVersion: 1 },
      { generation: 2, enrolmentCode: "code-again", charterVersion: 1 },
    ]);
    const { state } = (await world.loadPosition(made(positionId("position-1")))).model;
    expect(state.status === "bound" && state.session).toEqual({
      generation: 2,
      enrolmentCode: "code-again",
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
  it("throws, keeping nothing of the report-in: the position refuses the binding, which only a bug allows", async () => {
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
        /Policy BindSession was refused position_unknown on EnrolmentCodeRedeemed in enrolment-code\/code-1/,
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
    expect(await world.log()).toHaveLength(2);
    const values = await world.everyValue();
    expect(values).not.toContain("malformed");
    expect(values).not.toContain("tampered");
  });

  it("is refused with enrolment_code_invalid when its code is right but no code of its id was issued", async () => {
    const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
    const unknown = (await key.sign("enrolment_code", "code-unknown")).reveal();

    expect(await reportIn(unknown, 6_000)).toEqual(INVALID);
    expect(await world.log()).toHaveLength(2);
  });

  it("is refused when it was made with another workspace's key", async () => {
    const other = enrolmentCodeWorld(new Map([[CREDENTIAL_KEY_NAME, "another-key-also-32-bytes-long!!"]]));
    try {
      await other.given(positionCreated("position-1"));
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
      "PositionCreated",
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
    expect(await world.log()).toHaveLength(2);
  });
});

describe("retrying a report-in", () => {
  it("gives the same answer and token with the same command id and code, binding nothing again, even past the expiry", async () => {
    const first = await reportIn(text, 6_000);

    const again = await reportIn(text, EXPIRES_AT + 1);

    if (!first.ok || !again.ok) throw new Error("Expected both to give an answer");
    // A Secret's value is private, so toEqual alone would call two different tokens equal.
    expect({ ...again.value, token: again.value.token.reveal() }).toEqual({
      ...first.value,
      token: first.value.token.reveal(),
    });
    expect(await world.log()).toHaveLength(4);
  });

  it("gives the same refusal with the same command id and code, even once the refusal no longer holds", async () => {
    const first = await reportIn(text, EXPIRES_AT, "late");

    const again = await reportIn(text, 6_000, "late");

    expect([first, again]).toEqual([
      { ok: false, error: { code: "enrolment_code_expired" } },
      { ok: false, error: { code: "enrolment_code_expired" } },
    ]);
    expect(await world.log()).toHaveLength(2);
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
      await bare.given(positionCreated("position-1"));

      await expect(bare.reportIn({ commandId: command("report"), code: text }, noNewIds(6_000))).rejects.toThrow(
        /The host holds no secret named credential_key/,
      );
      expect(await bare.log()).toHaveLength(1);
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
