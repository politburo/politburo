import { describe, expect, expectTypeOf, it } from "vitest";
import { type NormalisedTopology, normaliseTopology } from "../topology-document/topology-document.ts";
import { type PositionKey, parsePositionKey } from "../topology-document/topology-names.ts";
import { type HeldKey, type PlanHash, planHash, storedPlanHash } from "./plan-hash.ts";

const DOCUMENT = { topology: "build", teams: { payments: { lead: { role: "lead" } } } };
const OTHER = { topology: "build", teams: { payments: { lead: { role: "lead" }, worker: { role: "worker" } } } };

function normalised(given: object): NormalisedTopology {
  const document = normaliseTopology(given);
  if (!document.ok) throw new Error("the test's document does not read");
  return document.value;
}

function key(text: string): PositionKey {
  const parsed = parsePositionKey(text);
  if (!parsed.ok) throw new Error(`the test's key ${text} does not read`);
  return parsed.value;
}

// No default for `applied`: a default would apply to an explicit undefined too.
function hashOf(
  version: number,
  applied: object | undefined,
  terminated: readonly PositionKey[] = [],
  held: readonly HeldKey[] = [],
): Promise<PlanHash> {
  return planHash({
    baseVersion: version,
    ...(applied === undefined ? {} : { applied: normalised(applied) }),
    document: normalised(DOCUMENT),
    terminated,
    held,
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

  it("covers the keys the apply terminates, in their order", async () => {
    const none = await hashOf(1, DOCUMENT);
    const one = await hashOf(1, DOCUMENT, [key("payments/lead")]);
    const two = await hashOf(1, DOCUMENT, [key("payments/lead"), key("payments/worker")]);

    expect(one).not.toBe(none);
    expect(two).not.toBe(one);
    expect(await hashOf(1, DOCUMENT, [key("payments/worker"), key("payments/lead")])).not.toBe(two);
  });

  it("covers each key removed a session holds, and the generation of one terminated (#259)", async () => {
    const lead = key("payments/lead");
    const none = await hashOf(1, DOCUMENT, [lead]);
    const held = await hashOf(1, DOCUMENT, [lead], [{ key: lead }]);
    const first = await hashOf(1, DOCUMENT, [lead], [{ key: lead, generation: 1 }]);
    const second = await hashOf(1, DOCUMENT, [lead], [{ key: lead, generation: 2 }]);

    expect(held).not.toBe(none);
    expect(first).not.toBe(held);
    expect(second).not.toBe(first);
    expect(await hashOf(1, DOCUMENT, [lead], [{ key: key("payments/worker") }])).not.toBe(held);
  });

  it("is the hash a server before #259 gave when the apply terminates none and no key removed is held, so a plan made then still names it", async () => {
    // Computed by the code at PR #322's head, which had no terminated or held keys.
    expect(await hashOf(1, DOCUMENT)).toBe("4cd5c44de8d8eb9c1336f3e9f953c26df95eaa8d84b087e8b85555c4dbbc4c97");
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
