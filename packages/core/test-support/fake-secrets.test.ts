import { describe, expect, it } from "vitest";
import { FakeSecrets } from "./fake-secrets.ts";
import { describeSecretsContract } from "./secrets-contract.ts";

describeSecretsContract("fake secrets", () => ({
  secrets: new FakeSecrets(new Map([["credential_key", "k-91b2"]])),
  held: { name: "credential_key", value: "k-91b2" },
  absent: "oauth_client_secret",
}));

describe("fake secrets", () => {
  it("holds none when made with no map", async () => {
    expect(await new FakeSecrets().get("credential_key")).toEqual({
      ok: false,
      error: { code: "secret_absent", name: "credential_key" },
    });
  });

  it("keeps what it was made with, whatever happens to the map after", async () => {
    const values = new Map([["credential_key", "k-91b2"]]);
    const secrets = new FakeSecrets(values);

    values.delete("credential_key");

    const result = await secrets.get("credential_key");
    expect(result.ok && result.value.reveal()).toBe("k-91b2");
  });

  it("gives an empty value as held, not absent", async () => {
    const result = await new FakeSecrets(new Map([["blank", ""]])).get("blank");

    expect(result.ok && result.value.reveal()).toBe("");
  });

  it("compares names exactly, so names that differ in case are two secrets", async () => {
    const secrets = new FakeSecrets(new Map([["token", "lower"]]));

    expect([await secrets.get("token"), await secrets.get("TOKEN")]).toEqual([
      { ok: true, value: expect.anything() },
      { ok: false, error: { code: "secret_absent", name: "TOKEN" } },
    ]);
  });
});
