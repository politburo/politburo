import { describe, expect, expectTypeOf, it } from "vitest";
import type { Result } from "../result/result.ts";
import { ID_MAX_LENGTH, type Id, type IdConstructor, type IdError, idConstructor } from "./id.ts";

type AppleId = Id<"AppleId">;
type PearId = Id<"PearId">;
const appleId: IdConstructor<"AppleId"> = idConstructor("AppleId");
const pearId: IdConstructor<"PearId"> = idConstructor("PearId");

function eat(apple: AppleId): string {
  return apple;
}

// Throwing here is a test's shortcut to a valid id; domain code checks `ok`.
function made<T>(result: Result<T, IdError>): T {
  if (!result.ok) throw new Error(`Expected an id, got ${result.error.code}`);
  return result.value;
}

describe("an id constructor", () => {
  it.each([
    ["a single character", "a"],
    ["a UUID", "0190a6f2-7b1c-7e3a-9d4f-2b6c8e1a5d70"],
    ["a ULID", "01JEXAMPLE0000000000000000"],
    ["a prefixed id", "pos_01JEXAMPLE"],
    ["a leading digit", "9lives"],
    ["mixed case, kept as given", "AbC"],
  ])("accepts %s", (_name, input) => {
    expect(appleId(input)).toEqual({ ok: true, value: input });
  });

  it("refuses an empty string", () => {
    expect(appleId("")).toEqual({ ok: false, error: { code: "id_empty", kind: "AppleId" } });
  });

  it("names the kind that was asked for in the error", () => {
    expect(pearId("")).toEqual({ ok: false, error: { code: "id_empty", kind: "PearId" } });
  });

  it("accepts an id of exactly the longest length", () => {
    const input = "a".repeat(ID_MAX_LENGTH);
    expect(appleId(input)).toEqual({ ok: true, value: input });
  });

  it("refuses an id one character past the longest length", () => {
    expect(appleId("a".repeat(ID_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: { code: "id_too_long", kind: "AppleId" },
    });
  });

  it("sets the longest length at 64", () => {
    expect(ID_MAX_LENGTH).toBe(64);
  });

  it.each([
    ["a space inside", "a b"],
    ["a leading space", " a"],
    ["a trailing space", "a "],
    ["a trailing newline", "a\n"],
    ["only a space", " "],
    ["a leading hyphen", "-a"],
    ["a leading underscore", "_a"],
    ["a slash", "a/b"],
    ["a dot", "a.b"],
    ["a colon", "a:b"],
    ["a letter outside ASCII", "café"],
    ["a NUL", "a\u0000b"],
  ])("refuses %s as malformed", (_name, input) => {
    expect(appleId(input)).toEqual({ ok: false, error: { code: "id_malformed", kind: "AppleId" } });
  });
});

describe("a branded id, to the compiler", () => {
  it("is accepted where its own kind is expected", () => {
    const apple = made(appleId("a1"));
    expectTypeOf(apple).toEqualTypeOf<AppleId>();
    expect(eat(apple)).toBe("a1");
  });

  it("is refused where another kind is expected", () => {
    const pear = made(pearId("p1"));
    // @ts-expect-error a pear id is not an apple id
    eat(pear);
    expectTypeOf<PearId>().not.toEqualTypeOf<AppleId>();
  });

  it("cannot be made from a plain string", () => {
    // @ts-expect-error only the constructor makes an id
    eat("a1");
    // @ts-expect-error only the constructor makes an id
    const apple: AppleId = "a1";
    expect(apple).toBe("a1");
  });

  it("is still a string", () => {
    expectTypeOf<AppleId>().toExtend<string>();
  });

  it("comes out of its constructor as a Result", () => {
    expectTypeOf(appleId("a1")).toEqualTypeOf<Result<AppleId, IdError>>();
    expectTypeOf(pearId("p1")).toEqualTypeOf<Result<PearId, IdError>>();
  });

  it("has a closed set of error codes", () => {
    expectTypeOf<IdError["code"]>().toEqualTypeOf<"id_empty" | "id_too_long" | "id_malformed">();
  });
});
