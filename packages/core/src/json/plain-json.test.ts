import { describe, expect, it } from "vitest";
import { parsePlainJson, parsePlainJsonObject } from "./plain-json.ts";

class Money {
  readonly cents: number;
  constructor(cents: number) {
    this.cents = cents;
  }
}

function refusedAt(path: string): unknown {
  return { ok: false, error: { code: "json_not_plain", path, reason: expect.any(String) } };
}

describe("parsePlainJson", () => {
  it("accepts plain JSON and returns an equal copy", () => {
    const value = { name: "a", tags: ["x", "y"], nested: { count: 2, none: null, flag: true, list: [[1], {}] } };

    const parsed = parsePlainJson(value);

    expect(parsed).toEqual({ ok: true, value });
    expect(parsed.ok && parsed.value).not.toBe(value);
  });

  it.each([
    ["a string", "a"],
    ["an empty string", ""],
    ["zero", 0],
    ["a negative number", -1.5],
    ["the largest number", Number.MAX_VALUE],
    ["true", true],
    ["false", false],
    ["null", null],
    ["an empty array", []],
    ["an empty object", {}],
  ])("accepts %s", (_name, value) => {
    expect(parsePlainJson(value)).toEqual({ ok: true, value });
  });

  it("returns what a round trip through JSON text returns", () => {
    const value = { "a b": [1, "two", null, { deep: [true, false] }], constructor: "kept", toString: "kept", é: "ü" };

    const parsed = parsePlainJson(value);

    expect(parsed).toEqual({ ok: true, value: JSON.parse(JSON.stringify(value)) });
  });

  it("accepts a value that appears twice without containing itself", () => {
    const shared = { n: 1 };
    const list = [1];

    expect(parsePlainJson({ a: shared, b: shared, c: [list, list] })).toEqual({
      ok: true,
      value: { a: { n: 1 }, b: { n: 1 }, c: [[1], [1]] },
    });
  });

  it.each([
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["negative infinity", Number.NEGATIVE_INFINITY],
    ["negative zero", -0],
  ])("refuses %s, which JSON text cannot hold", (_name, value) => {
    expect(parsePlainJson(value)).toEqual(refusedAt("$"));
    expect(parsePlainJson({ items: [1, { ratio: value }] })).toEqual(refusedAt("$.items[1].ratio"));
  });

  it.each([
    ["undefined", undefined],
    ["a bigint", 1n],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
  ])("refuses %s", (_name, value) => {
    expect(parsePlainJson(value)).toEqual(refusedAt("$"));
    expect(parsePlainJson({ note: value })).toEqual(refusedAt("$.note"));
    expect(parsePlainJson([value])).toEqual(refusedAt("$[0]"));
  });

  it.each([
    ["a Date", new Date(0)],
    ["a Map", new Map([["a", 1]])],
    ["a Set", new Set([1])],
    ["a class instance", new Money(100)],
    ["an object with no prototype", Object.create(null)],
  ])("refuses %s", (_name, value) => {
    expect(parsePlainJson(value)).toEqual(refusedAt("$"));
    expect(parsePlainJson({ at: value })).toEqual(refusedAt("$.at"));
  });

  it("refuses an array with a hole", () => {
    const holed = [1, 2, 3];
    delete holed[1];

    expect(parsePlainJson({ list: holed })).toEqual(refusedAt("$.list"));
  });

  it("refuses an array with a property", () => {
    const list = Object.assign([1, 2], { note: "dropped by JSON.stringify" });

    expect(parsePlainJson(list)).toEqual(refusedAt("$"));
  });

  it("refuses an array of a subclass, which can answer for its items through its own methods", () => {
    class Quiet extends Array<number> {
      override keys(): ArrayIterator<number> {
        return [].keys();
      }
      override entries(): ArrayIterator<[number, number]> {
        return [].entries();
      }
    }
    const quiet = Quiet.from([1, 2]);

    expect(JSON.stringify(quiet)).toBe("[1,2]");
    expect(parsePlainJson(quiet)).toEqual(refusedAt("$"));
    expect(parsePlainJson({ list: quiet })).toEqual(refusedAt("$.list"));
  });

  it("refuses an array with its own keys method, as an array with a property", () => {
    const list = Object.assign([1, 2], { keys: () => [].keys() });

    expect(parsePlainJson(list)).toEqual(refusedAt("$"));
  });

  it("refuses a symbol key", () => {
    expect(parsePlainJson({ a: 1, [Symbol("s")]: 2 })).toEqual(refusedAt("$"));
  });

  it("refuses a property that is not enumerable", () => {
    const value = Object.defineProperty({ a: 1 }, "hidden", { value: 2, enumerable: false });

    expect(parsePlainJson(value)).toEqual(refusedAt("$.hidden"));
  });

  it("refuses a getter, and does not run it", () => {
    let ran = false;
    const value = {
      get computed(): number {
        ran = true;
        return 1;
      },
    };

    expect(parsePlainJson(value)).toEqual(refusedAt("$.computed"));
    expect(ran).toBe(false);
  });

  it("refuses a getter at an array index, and does not run it", () => {
    let ran = false;
    const list = Object.defineProperty([1, 2], "1", {
      enumerable: true,
      get(): number {
        ran = true;
        return 2;
      },
    });

    expect(parsePlainJson(list)).toEqual(refusedAt("$[1]"));
    expect(ran).toBe(false);
  });

  it("refuses an own key named __proto__, at any depth", () => {
    // JSON.parse makes __proto__ an own key; an object literal would set the prototype instead.
    const top: unknown = JSON.parse('{"__proto__": {"admin": true}}');
    const nested: unknown = JSON.parse('{"a": [{"__proto__": 1}]}');

    expect(parsePlainJson(top)).toEqual(refusedAt("$.__proto__"));
    expect(parsePlainJson(nested)).toEqual(refusedAt("$.a[0].__proto__"));
  });

  it("refuses an object that contains itself", () => {
    const value: Record<string, unknown> = { name: "a" };
    value.self = { back: value };

    expect(parsePlainJson(value)).toEqual(refusedAt("$.self.back"));
  });

  it("refuses an array that contains itself", () => {
    const list: unknown[] = [1];
    list.push([list]);

    expect(parsePlainJson(list)).toEqual(refusedAt("$[1][0]"));
  });
});

describe("parsePlainJsonObject", () => {
  it("accepts an object and returns an equal copy", () => {
    const value = { a: [1, { b: null }] };

    const parsed = parsePlainJsonObject(value);

    expect(parsed).toEqual({ ok: true, value });
    expect(parsed.ok && parsed.value).not.toBe(value);
  });

  it.each([
    ["an array", [1]],
    ["null", null],
    ["a string", "a"],
    ["a number", 1],
    ["undefined", undefined],
  ])("refuses %s at the top", (_name, value) => {
    expect(parsePlainJsonObject(value)).toEqual(refusedAt("$"));
  });

  it("refuses what parsePlainJson refuses inside the object", () => {
    expect(parsePlainJsonObject({ ratio: Number.NaN })).toEqual(refusedAt("$.ratio"));
    expect(parsePlainJsonObject(new Money(1))).toEqual(refusedAt("$"));
  });
});
