import { describe, expect, it } from "vitest";
import { nestsWithin } from "./http-route.ts";

// The depth scan a body passes before it is parsed: given a JSON text and a
// bound, then whether it nests within it.

describe("the depth of a JSON text", () => {
  it.each([
    ["a scalar", "1", 0],
    ["an empty object", "{}", 1],
    ["an array in an object", '{"a":[1]}', 2],
    ["siblings, which add no depth", "[[1],[2],[3]]", 2],
  ])("counts %s as its depth", (_name, text, depth) => {
    expect(nestsWithin(text, depth)).toBe(true);
    expect(nestsWithin(text, depth - 1)).toBe(depth === 0);
  });

  it("does not count brackets inside a string", () => {
    expect(nestsWithin('{"a":"[[[[{{{{"}', 1)).toBe(true);
  });

  it("reads an escaped quote as inside the string", () => {
    expect(nestsWithin('{"a":"\\"[[["}', 1)).toBe(true);
    expect(nestsWithin('{"a":"\\\\","b":[[1]]}', 2)).toBe(false);
  });
});
