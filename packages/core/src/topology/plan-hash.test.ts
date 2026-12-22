import { describe, expect, expectTypeOf, it } from "vitest";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { type PlanHash, planHash, storedPlanHash } from "./plan-hash.ts";

const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };
const OTHER = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

function normalised(given: object): NormalisedTopology {
  const document = normaliseTopology(given);
  if (!document.ok) throw new Error("the test's document does not read");
  return document.value;
}

// No default for `applied`: a default would apply to an explicit undefined too.
function hashOf(version: number, applied: object | undefined): Promise<PlanHash> {
  return planHash({
    baseVersion: version,
    ...(applied === undefined ? {} : { applied: normalised(applied) }),
    document: normalised(DOCUMENT),
  });
}

describe("a plan's hash", () => {
  it("is 64 lowercase hex digits, the form the parser reads", async () => {
    const hash = await hashOf(1, DOCUMENT);

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(storedPlanHash.parse(hash)).toBe(hash);
  });

  it("covers the document applied at the base version, as well as the version and the new document", async () => {
    const over = await hashOf(1, DOCUMENT);

    expect(await hashOf(1, OTHER)).not.toBe(over);
    expect(await hashOf(1, undefined)).not.toBe(over);
    expect(await hashOf(2, DOCUMENT)).not.toBe(over);
    expect(await hashOf(1, DOCUMENT)).toBe(over);
  });

  it("is read from a request only in that form", () => {
    for (const text of ["a".repeat(63), "a".repeat(65), "A".repeat(64), `${"a".repeat(63)}g`]) {
      expect(storedPlanHash.safeParse(text).success).toBe(false);
    }
  });

  it("is a type a plain string is not", async () => {
    const hash = await hashOf(1, DOCUMENT);
    const text: string = hash;
    // @ts-expect-error a string is not a plan hash until it is read as one
    const wrong: PlanHash = text;
    expect(wrong).toBe(hash);
    expectTypeOf(storedPlanHash.parse(text)).toEqualTypeOf<PlanHash>();
  });
});
