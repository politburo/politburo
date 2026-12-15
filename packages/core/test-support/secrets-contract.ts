import { describe, expect, it } from "vitest";
import type { Secrets } from "../src/secrets/secrets.ts";

/**
 * Secrets under test, holding one secret the set-up put there by the host's
 * own means, and the name of one it does not hold.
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

    it("refuses a name that differs from one it holds only in case", async () => {
      const { secrets, held } = open();
      const other = held.name === held.name.toUpperCase() ? held.name.toLowerCase() : held.name.toUpperCase();
      if (other === held.name) throw new Error(`The held secret's name, ${held.name}, needs a letter for this test`);

      const result = await secrets.get(other);

      expect(result).toEqual({ ok: false, error: { code: "secret_absent", name: other } });
    });

    it("refuses the empty name", async () => {
      const { secrets } = open();

      expect(await secrets.get("")).toEqual({ ok: false, error: { code: "secret_absent", name: "" } });
    });
  });
}
