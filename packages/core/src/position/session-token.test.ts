import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type EnrolmentCodeWorld,
  enrolmentCodeWorld,
  KEY,
  positionCreated,
  topologyApplied,
} from "../../test-support/enrolment-code/enrolment-code-world.ts";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { command, firstOwnerBound, made, noNewIds } from "../../test-support/topology/topology-world.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey, type CredentialKind } from "../credential/credential.ts";
import { positionId } from "../position-id/position-id.ts";
import { instant } from "../time/time.ts";
import { topologyName } from "../topology-document/topology-names.ts";
import { sessionTokenSubject } from "./session-token.ts";

// Given a position and the report-ins that bound it, when a session token is
// presented, then the caller it makes, session_replaced, or
// session_token_invalid.

let world: EnrolmentCodeWorld;
beforeEach(async () => {
  world = enrolmentCodeWorld();
  await world.given(
    topologyApplied(),
    positionCreated("position-1"),
    positionCreated("position-2"),
    firstOwnerBound("ada"),
  );
});
afterEach(() => world.dispose());

const INVALID = { ok: false, error: { code: "session_token_invalid" } };
const REPLACED = { ok: false, error: { code: "session_replaced" } };

/** Issues a code for `position` and reports in with it under command `name`, giving the session token's text. */
async function boundToken(name: string, position = "position-1"): Promise<string> {
  const issued = await world.issue(
    {
      commandId: command(`issue-${name}`),
      topology: made(topologyName("build")),
      position: made(positionId(position)),
      issuedBy: { kind: "person", id: "ada" },
    },
    { now: made(instant(5_000)), newId: () => `code-${name}` },
  );
  if (!issued.ok) throw new Error(`Expected a code, got ${issued.error.code}`);
  const reported = await world.reportIn(
    { commandId: command(`report-${name}`), code: issued.value.text.reveal() },
    noNewIds(6_000),
  );
  if (!reported.ok) throw new Error(`Expected a report-in, got ${reported.error.code}`);
  return reported.value.token.reveal();
}

/** A token signed with the world's key for any subject, as only a holder of the key could make. */
async function signed(subject: string, kind: CredentialKind = "session_token"): Promise<string> {
  const key = await CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, KEY]])));
  return (await key.sign(kind, subject)).reveal();
}

describe("authenticating the token a report-in gave", () => {
  it("gives a position caller, with the position and the generation it speaks for", async () => {
    const token = await boundToken("first");

    expect(await world.authenticate(token)).toEqual({
      ok: true,
      value: { kind: "position", position: "position-1", generation: 1 },
    });
  });

  it("keeps each position's token apart", async () => {
    const one = await boundToken("one", "position-1");
    const two = await boundToken("two", "position-2");

    expect([await world.authenticate(one), await world.authenticate(two)]).toEqual([
      { ok: true, value: { kind: "position", position: "position-1", generation: 1 } },
      { ok: true, value: { kind: "position", position: "position-2", generation: 1 } },
    ]);
  });
});

describe("a position bound again", () => {
  it("refuses the first session's token as session_replaced and accepts the second's", async () => {
    const first = await boundToken("first");

    const second = await boundToken("second");

    expect(await world.authenticate(first)).toEqual(REPLACED);
    expect(await world.authenticate(second)).toEqual({
      ok: true,
      value: { kind: "position", position: "position-1", generation: 2 },
    });
  });

  it("refuses every earlier generation as session_replaced, once a third binding holds the position", async () => {
    const first = await boundToken("first");
    const second = await boundToken("second");
    await boundToken("third");

    expect([await world.authenticate(first), await world.authenticate(second)]).toEqual([REPLACED, REPLACED]);
  });

  it("refuses a replaced token whose code is wrong as session_token_invalid, not session_replaced", async () => {
    const first = await boundToken("first");
    await boundToken("second");
    const last = first.at(-1) === "0" ? "1" : "0";

    expect(await world.authenticate(`${first.slice(0, -1)}${last}`)).toEqual(INVALID);
  });

  it("refuses the token a retry of the first report-in gives again, since the retry binds nothing", async () => {
    const first = await boundToken("first");
    await boundToken("second");

    const retried = await world.reportIn(
      { commandId: command("report-first"), code: await signed("code-first", "enrolment_code") },
      noNewIds(7_000),
    );

    expect(retried.ok && retried.value.token.reveal()).toBe(first);
    expect(await world.authenticate(first)).toEqual(REPLACED);
  });
});

describe("a token that does not speak for a bound session", () => {
  it("is refused when malformed, tampered with, or made with another key", async () => {
    const token = await boundToken("first");
    const last = token.at(-1) === "0" ? "1" : "0";
    const other = await CredentialKey.fetch(
      new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, "another-key-also-32-bytes-long!!"]])),
    );
    const foreign = (await other.sign("session_token", "position-1.1")).reveal();

    expect([
      await world.authenticate("not a token"),
      await world.authenticate(`${token.slice(0, -1)}${last}`),
      await world.authenticate(foreign),
    ]).toEqual([INVALID, INVALID, INVALID]);
  });

  it("is refused when it is an enrolment code, even one for the same subject", async () => {
    await boundToken("first");

    expect(await world.authenticate(await signed("position-1.1", "enrolment_code"))).toEqual(INVALID);
  });

  it("is refused when it is a mailbox token, whatever its subject", async () => {
    await boundToken("first");

    expect([
      await world.authenticate(await signed("position-1.1", "mailbox_token")),
      await world.authenticate(await signed("position-1.1.3605000", "mailbox_token")),
    ]).toEqual([INVALID, INVALID]);
  });

  it("is refused for a position never created, one created but never bound, and a generation not yet bound", async () => {
    await boundToken("first");

    expect([
      await world.authenticate(await signed("position-9.1")),
      await world.authenticate(await signed("position-2.1")),
      await world.authenticate(await signed("position-1.2")),
    ]).toEqual([INVALID, INVALID, INVALID]);
  });

  it("is refused as session_token_invalid, not session_replaced, for a generation past the current one once bound again", async () => {
    await boundToken("first");
    await boundToken("second");

    expect(await world.authenticate(await signed("position-1.3"))).toEqual(INVALID);
  });

  it("throws, naming the secret, when the host holds no credential key", async () => {
    const token = await boundToken("first");
    const bare = enrolmentCodeWorld(new Map());
    try {
      await expect(bare.authenticate(token)).rejects.toThrow(/The host holds no secret named credential_key/);
    } finally {
      bare.dispose();
    }
  });
});

describe("reading a token's subject", () => {
  const read = (subject: string) => {
    const result = sessionTokenSubject(subject);
    return result.ok ? result.value : "refused";
  };

  it("reads the position's id, a dot and the generation", () => {
    expect(read("position-1.3")).toEqual({ position: "position-1", generation: 3 });
  });

  it("takes generation 1 at least: 1 is read, 0 refused", () => {
    expect(read("position-1.1")).toEqual({ position: "position-1", generation: 1 });
    expect(read("position-1.0")).toBe("refused");
  });

  it("takes a generation a number holds exactly: the largest safe integer is read, one more refused", () => {
    expect(read(`position-1.${Number.MAX_SAFE_INTEGER}`)).toEqual({
      position: "position-1",
      generation: Number.MAX_SAFE_INTEGER,
    });
    expect(read("position-1.9007199254740992")).toBe("refused");
  });

  it("refuses every other text, so one token has one text", () => {
    const refused = [
      "position-1.01",
      "position-1.+1",
      "position-1.1e3",
      "position-1. 1",
      "position-1.1.1",
      "position-1",
      ".1",
      "position 1.1",
      "",
    ];
    for (const subject of refused) {
      expect([subject, read(subject)]).toEqual([subject, "refused"]);
    }
  });
});
