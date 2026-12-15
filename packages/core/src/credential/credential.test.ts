import { describe, expect, it } from "vitest";
import { FakeSecrets } from "../../test-support/fake-secrets.ts";
import { idConstructor } from "../id/id.ts";
import { Secret } from "../secret/secret.ts";
import { CREDENTIAL_KEY_NAME, CredentialKey } from "./credential.ts";

// Signing and checking a credential with the key the host holds. The text of
// a credential is its id, a dot and HMAC-SHA-256 over its kind and id.

const KEY = "a-credential-key-of-32-bytes-ok!";
const testId = idConstructor("TestId");

function keyOf(value: string): Promise<CredentialKey> {
  return CredentialKey.fetch(new FakeSecrets(new Map([[CREDENTIAL_KEY_NAME, value]])));
}

async function verify(key: CredentialKey, text: string): Promise<unknown> {
  return key.verify({ kind: "enrolment_code", text: new Secret(text), subject: testId });
}

describe("signing a credential", () => {
  it("gives the id, a dot and HMAC-SHA-256 over the kind and the id, in lowercase hex", async () => {
    // Worked out apart from the code: printf 'enrolment_code:code-1' | openssl dgst -sha256 -hmac "$KEY"
    const text = await (await keyOf(KEY)).sign("enrolment_code", "code-1");

    expect(text.reveal()).toBe("code-1.03cffedab7bdf8c50f6eb1d00555a6362e044367fb94f0379562f7137636a2bc");
  });

  it("gives the same text every time, so nothing need be stored to give it again", async () => {
    const [first, second] = await Promise.all([
      (await keyOf(KEY)).sign("enrolment_code", "code-1"),
      (await keyOf(KEY)).sign("enrolment_code", "code-1"),
    ]);

    expect(first?.reveal()).toBe(second?.reveal());
  });

  it("wraps the text in a Secret, which prints as redacted", async () => {
    const text = await (await keyOf(KEY)).sign("enrolment_code", "code-1");

    expect([String(text), JSON.stringify({ text })]).toEqual(["redacted", '{"text":"redacted"}']);
  });
});

describe("checking a credential", () => {
  it("gives the id of a credential this key signed for the kind", async () => {
    const key = await keyOf(KEY);

    expect(await verify(key, (await key.sign("enrolment_code", "code-1")).reveal())).toEqual({
      ok: true,
      value: "code-1",
    });
  });

  it("refuses a credential signed with another key", async () => {
    const other = await keyOf("another-key-also-32-bytes-long!!");

    const text = (await other.sign("enrolment_code", "code-1")).reveal();

    expect(await verify(await keyOf(KEY), text)).toEqual({ ok: false, error: { code: "credential_invalid" } });
  });

  it("refuses a credential of another kind for the same subject, in either direction", async () => {
    const key = await keyOf(KEY);
    const asToken = (await key.sign("session_token", "code-1")).reveal();
    const asCode = (await key.sign("enrolment_code", "code-1")).reveal();

    expect([
      await verify(key, asToken),
      await key.verify({ kind: "session_token", text: new Secret(asCode), subject: testId }),
    ]).toEqual([
      { ok: false, error: { code: "credential_invalid" } },
      { ok: false, error: { code: "credential_invalid" } },
    ]);
  });

  it("reads a subject with dots of its own: the code is what follows the last dot", async () => {
    const key = await keyOf(KEY);
    const pair = (subject: string) => {
      const [first, second, ...rest] = subject.split(".");
      return first !== undefined && second !== undefined && rest.length === 0
        ? { ok: true as const, value: [first, second] }
        : { ok: false as const, error: { code: "not_a_pair" } };
    };
    const text = (await key.sign("session_token", "position-1.3")).reveal();

    expect(text).toMatch(/^position-1\.3\.[0-9a-f]{64}$/);
    expect(await key.verify({ kind: "session_token", text: new Secret(text), subject: pair })).toEqual({
      ok: true,
      value: ["position-1", "3"],
    });
  });

  it("refuses a code over the id alone, so the kind is covered", async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(KEY),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const bare = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("code-1"));
    const text = `code-1.${Array.from(new Uint8Array(bare), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

    expect(await verify(await keyOf(KEY), text)).toEqual({ ok: false, error: { code: "credential_invalid" } });
  });

  it("refuses a text of the wrong shape, though its code would verify", async () => {
    const key = await keyOf(KEY);
    const code = (await key.sign("enrolment_code", "code-1")).reveal().slice("code-1.".length);
    // Each signed for exactly what it presents, so only the shape is wrong.
    const signedEmpty = (await key.sign("enrolment_code", "")).reveal();
    const signedBadId = (await key.sign("enrolment_code", "code 1")).reveal();

    const refused = [
      `code-1${code}`,
      `code-1.${code.toUpperCase()}`,
      `code-1.${code.slice(2)}`,
      `code-1.${code}00`,
      `code-1.${code}.`,
      `code-1..${code}`,
      `prefix.code-1.${code}`,
      ` code-1.${code}`,
      `code-1.${code}\n`,
      signedEmpty,
      signedBadId,
      "",
    ];
    for (const text of refused) {
      expect([text, await verify(key, text)]).toEqual([text, { ok: false, error: { code: "credential_invalid" } }]);
    }
  });
});

describe("fetching the key", () => {
  it("throws, naming the secret, when the host holds none by that name", async () => {
    await expect(CredentialKey.fetch(new FakeSecrets())).rejects.toThrow(
      /The host holds no secret named credential_key/,
    );
  });

  it("accepts a key of 32 bytes and refuses one of 31", async () => {
    await expect(keyOf("k".repeat(32))).resolves.toBeInstanceOf(CredentialKey);
    await expect(keyOf("k".repeat(31))).rejects.toThrow(
      /The secret credential_key is 31 bytes; a credential key needs 32 or more/,
    );
  });

  it("counts bytes of UTF-8, not characters", async () => {
    await expect(keyOf("é".repeat(16))).resolves.toBeInstanceOf(CredentialKey);
    await expect(keyOf(`${"é".repeat(15)}k`)).rejects.toThrow(/is 31 bytes/);
  });
});
