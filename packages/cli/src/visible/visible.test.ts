import { describe, expect, it } from "vitest";
import { visibleBody, visibleJson, visibleLine } from "./visible.ts";

// Each range the rule escapes (#130), by its first and last character, with the
// characters just outside it, which pass as they are, so a range moved by one
// either way fails.
const ESCAPED: readonly (readonly [string, string])[] = [
  ["\u0000", "\\x00"],
  ["\u001f", "\\x1f"],
  ["\u007f", "\\x7f"],
  ["\u0080", "\\u0080"],
  ["\u009b", "\\u009b"],
  ["\u009f", "\\u009f"],
  ["\u2028", "\\u2028"],
  ["\u2029", "\\u2029"],
  ["\u202a", "\\u202a"],
  ["\u202e", "\\u202e"],
  ["\u2066", "\\u2066"],
  ["\u2069", "\\u2069"],
  ["\u{e0000}", "\\u{e0000}"],
  ["\u{e0041}", "\\u{e0041}"],
  ["\u{e007f}", "\\u{e007f}"],
];

// Just outside each range, and the marks and joiners the rule leaves: ordinary
// text in several scripts, and most compound emoji, need them.
const LEFT: readonly string[] = [
  " ",
  "~",
  "\u00a0",
  "\u2027",
  "\u202f",
  "\u2065",
  "\u206a",
  "\u{dffff}",
  "\u{e0080}",
  "\u200e",
  "\u200f",
  "\u061c",
  "\u200c",
  "\u200d",
  "é",
  "👩‍💻",
];

describe("a line made visible", () => {
  it.each(ESCAPED)("shows %j as %s", (character, shown) => {
    expect(visibleLine(`a${character}b`)).toBe(`a${shown}b`);
  });

  it.each(LEFT)("leaves %j as it is", (character) => {
    expect(visibleLine(`a${character}b`)).toBe(`a${character}b`);
  });

  it("shows a tab and a newline, which would end it or break it", () => {
    expect(visibleLine("a\tb\nc")).toBe("a\\x09b\\x0ac");
  });
});

describe("a body made visible", () => {
  it.each(ESCAPED.filter(([character]) => character !== "\t" && character !== "\n"))(
    "shows %j as %s",
    (character, shown) => {
      expect(visibleBody(`a${character}b`)).toBe(`a${shown}b`);
    },
  );

  it.each(LEFT)("leaves %j as it is", (character) => {
    expect(visibleBody(`a${character}b`)).toBe(`a${character}b`);
  });

  it("keeps its tabs and newlines", () => {
    expect(visibleBody("a\tb\nc")).toBe("a\tb\nc");
  });
});

describe("a value made visible as JSON", () => {
  it.each(ESCAPED)("escapes %j and parses back to the same value", (character) => {
    const text = visibleJson({ body: `a${character}b` });
    expect(text.includes(character)).toBe(false);
    expect(JSON.parse(text)).toEqual({ body: `a${character}b` });
  });

  it("writes a tag character as its two UTF-16 halves, the form JSON has for it", () => {
    expect(visibleJson("\u{e0041}")).toBe('"\\udb40\\udc41"');
  });

  it.each(LEFT)("leaves %j as it is", (character) => {
    expect(visibleJson(`a${character}b`)).toBe(JSON.stringify(`a${character}b`));
  });
});
