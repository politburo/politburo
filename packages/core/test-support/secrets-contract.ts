import { describe, expect, it } from "vitest";
import type { Secrets } from "../src/secrets/secrets.ts";

/**
 * Secrets under test, holding one secret the set-up put there by the host's
 * own means, and the name of one it does not hold. Only the set-up knows
 * which names its host holds, so a name the contract made up, such as a case
 * variant of the held one, could be held too; the contract asks about no other.
 */
export type SecretsUnderTest = {
  readonly secrets: Secrets;
  readonly held: { readonly name: string; readonly value: string };
  readonly absent: string;
};

/** Tests any implementation of `Secrets`. */
export function describeSecretsContract(name: string, open: () => SecretsUnderTest): void {
  describe(`${name}: secrets contract`, () => {
    it("gives a secret it holds, which reveals its value", async () => {
      const { secrets, held } = open();

      const result = await secrets.get(held.name);

      expect(result.ok && result.value.reveal()).toBe(held.value);
    });

    it("gives the secret wrapped, so printing or serialising it shows no value", async () => {
      const { secrets, held } = open();

      const result = await secrets.get(held.name);

      if (!result.ok) throw new Error(`Expected the secret, got ${result.error.code}`);
      expect([String(result.value), JSON.stringify({ key: result.value })]).toEqual(["redacted", '{"key":"redacted"}']);
    });

    it("refuses a name it does not hold with secret_absent, naming it", async () => {
      const { secrets, absent } = open();

      const result = await secrets.get(absent);

      expect(result).toEqual({ ok: false, error: { code: "secret_absent", name: absent } });
    });
  });
}
