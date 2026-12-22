import { describe, expect, expectTypeOf, it } from "vitest";
import { normaliseTopology } from "../topology-document/topology-document.ts";
import { type PlanHash, planHash, storedPlanHash } from "./plan-hash.ts";

const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };

async function hashOf(version: number): Promise<PlanHash> {
  const document = normaliseTopology(DOCUMENT);
  if (!document.ok) throw new Error("the test's document does not read");
  return planHash(version, document.value);
}

describe("a plan's hash", () => {
  it("is 64 lowercase hex digits, the form the parser reads", async () => {
    const hash = await hashOf(1);

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(storedPlanHash.parse(hash)).toBe(hash);
  });

  it("is read from a request only in that form", () => {
    for (const text of ["a".repeat(63), "a".repeat(65), "A".repeat(64), `${"a".repeat(63)}g`]) {
      expect(storedPlanHash.safeParse(text).success).toBe(false);
    }
  });

  it("is a type a plain string is not", async () => {
    const hash = await hashOf(1);
    const text: string = hash;
    // @ts-expect-error a string is not a plan hash until it is read as one
    const wrong: PlanHash = text;
    expect(wrong).toBe(hash);
    expectTypeOf(storedPlanHash.parse(text)).toEqualTypeOf<PlanHash>();
  });
});
