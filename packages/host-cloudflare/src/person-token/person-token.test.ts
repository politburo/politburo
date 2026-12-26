import { Secret } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { workspaceId } from "../workspace-id/workspace-id.ts";
import { DEPLOYMENT_SECRET_MIN_BYTES } from "../workspace-secrets/workspace-secrets.ts";
import { PERSON_TOKEN_KEY_MESSAGE, PERSON_TOKEN_PREFIX, PersonTokenKey } from "./person-token.ts";

const SECRET = new Secret("a-deployment-secret-of-forty-bytes-long!");
const PERSON = { person: "p-6f1c2b9e-4d1a-4c2e-9b3f-0a1b2c3d4e5f", generation: 3 };

async function signed(subject = PERSON, secret = SECRET): Promise<string> {
  return (await (await PersonTokenKey.derive(secret)).sign(subject)).reveal();
}

async function verified(text: string, secret = SECRET) {
  return (await PersonTokenKey.derive(secret)).verify(new Secret(text));
}

describe("a person token", () => {
  it("names the person and generation it was signed for, under a key derived again from the same secret", async () => {
    const text = await signed();

    expect(text.startsWith(`${PERSON_TOKEN_PREFIX}.${PERSON.person}.3.`)).toBe(true);
    expect(await verified(text)).toEqual(PERSON);
  });

  it("is the same text every time for the same subject, and another for another generation or person", async () => {
    const [first, again, later, another] = await Promise.all([
      signed(),
      signed(),
      signed({ ...PERSON, generation: 4 }),
      signed({ ...PERSON, person: "p-another" }),
    ]);

    expect(again).toBe(first);
    expect(new Set([first, later, another]).size).toBe(3);
  });

  it("reads as nobody's under another deployment secret", async () => {
    const text = await signed();

    expect(await verified(text, new Secret("another-deployment-secret-of-forty-bytes"))).toBeUndefined();
  });

  it("reads as nobody's once its subject or code is changed, though the shape still reads", async () => {
    const text = await signed();
    const code = text.slice(-64);
    const flipped = `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`;

    const answers = await Promise.all([
      verified(text.replace(".3.", ".4.")),
      verified(text.replace(PERSON.person, "p-6f1c2b9e-4d1a-4c2e-9b3f-0a1b2c3d4e5e")),
      verified(`${text.slice(0, -64)}${flipped}`),
    ]);

    expect(answers).toEqual([undefined, undefined, undefined]);
  });

  it("has one text for each subject: a generation with a leading zero, a code in capitals, or another prefix reads as nobody's", async () => {
    const text = await signed();

    const answers = await Promise.all([
      verified(text.replace(".3.", ".03.")),
      verified(`${text.slice(0, -64)}${text.slice(-64).toUpperCase()}`),
      verified(text.replace(PERSON_TOKEN_PREFIX, "pbp2")),
      verified(text.replace(PERSON_TOKEN_PREFIX, "PBP1")),
      verified(`${text}0`),
      verified(text.slice(0, -1)),
      verified(` ${text}`),
    ]);

    expect(answers).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    // The capitals are a check of their own: a code that differs only in case is still the same bytes.
    expect(text.slice(-64)).not.toBe(text.slice(-64).toUpperCase());
  });

  it("reads a generation up to the largest safe integer, and none past it", async () => {
    const largest = await signed({ ...PERSON, generation: Number.MAX_SAFE_INTEGER });
    const past = largest.replace(`.${Number.MAX_SAFE_INTEGER}.`, `.${Number.MAX_SAFE_INTEGER + 1}.`);

    expect(await verified(largest)).toEqual({ ...PERSON, generation: Number.MAX_SAFE_INTEGER });
    expect(await verified(past)).toBeUndefined();
  });

  it("is signed only for a subject verify would read: an id the directory makes and a generation from 1", async () => {
    const key = await PersonTokenKey.derive(SECRET);
    const refused = [
      { ...PERSON, person: "p-with.a-dot" },
      { ...PERSON, person: "P-capital" },
      { ...PERSON, person: "" },
      { ...PERSON, person: "p".repeat(65) },
      { ...PERSON, generation: 0 },
      { ...PERSON, generation: -1 },
      { ...PERSON, generation: 1.5 },
      { ...PERSON, generation: Number.MAX_SAFE_INTEGER + 1 },
    ];

    for (const subject of refused) await expect(key.sign(subject)).rejects.toThrow("signed only for");
    expect(await verified(await signed({ ...PERSON, person: "p".repeat(64), generation: 1 }))).toEqual({
      person: "p".repeat(64),
      generation: 1,
    });
  });

  it("is derived with a message no workspace id can be, so its key is never a workspace's credential key", () => {
    // Each workspace's key is derived from the same secret with its id.
    expect(workspaceId(PERSON_TOKEN_KEY_MESSAGE).ok).toBe(false);
  });

  it(`is derived only from a deployment secret of ${DEPLOYMENT_SECRET_MIN_BYTES} bytes or more`, async () => {
    const atBound = new Secret("x".repeat(DEPLOYMENT_SECRET_MIN_BYTES));
    const under = new Secret("x".repeat(DEPLOYMENT_SECRET_MIN_BYTES - 1));

    await expect(PersonTokenKey.derive(atBound)).resolves.toBeInstanceOf(PersonTokenKey);
    await expect(PersonTokenKey.derive(under)).rejects.toThrow(`${DEPLOYMENT_SECRET_MIN_BYTES - 1} bytes`);
  });

  it("prints as redacted", async () => {
    const token = await (await PersonTokenKey.derive(SECRET)).sign(PERSON);

    expect(JSON.stringify({ token })).not.toContain(PERSON_TOKEN_PREFIX);
  });
});
