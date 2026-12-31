import { describe, expect, it } from "vitest";
import { visibleBody, visibleJson, visibleLine } from "./visible-text.ts";

// What the rule escapes (#130): the controls, the separators and every
// character of \p{Default_Ignorable_Code_Point} but those left by name. Each
// range by its first and last character, and a character of the property next
// to each one left by name, so a range moved by one, or a name left out or
// added, fails.
const ESCAPED: readonly (readonly [string, string])[] = [
  ["\u0000", "\\x00"],
  ["\u001f", "\\x1f"],
  ["\u007f", "\\x7f"],
  ["\u0080", "\\u0080"],
  ["\u009b", "\\u009b"],
  ["\u009f", "\\u009f"],
  ["\u2028", "\\u2028"],
  ["\u2029", "\\u2029"],
  // The property, kind by kind: the soft hyphen, the grapheme joiner, the fillers.
  ["\u00ad", "\\u00ad"],
  ["\u034f", "\\u034f"],
  ["\u115f", "\\u115f"],
  ["\u3164", "\\u3164"],
  ["\uffa0", "\\uffa0"],
  // The Mongolian selectors and vowel separator.
  ["\u180b", "\\u180b"],
  ["\u180e", "\\u180e"],
  // The zero-width space, beside the joiners and marks left by name.
  ["\u200b", "\\u200b"],
  // The bidi embeddings and overrides.
  ["\u202a", "\\u202a"],
  ["\u202e", "\\u202e"],
  // The word joiner, the invisible operators, the isolates and the rest of the block.
  ["\u2060", "\\u2060"],
  ["\u2064", "\\u2064"],
  ["\u2065", "\\u2065"],
  ["\u2066", "\\u2066"],
  ["\u2069", "\\u2069"],
  ["\u206f", "\\u206f"],
  // The variation selectors, beside the two left by name.
  ["\ufe00", "\\ufe00"],
  ["\ufe0d", "\\ufe0d"],
  // The byte order mark, and the unassigned characters of the property.
  ["\ufeff", "\\ufeff"],
  ["\ufff0", "\\ufff0"],
  ["\ufff8", "\\ufff8"],
  // The shorthand format controls and the musical ones.
  ["\u{1bca0}", "\\u{1bca0}"],
  ["\u{1d173}", "\\u{1d173}"],
  // The tag characters, the supplementary variation selectors and the rest of the plane's block.
  ["\u{e0000}", "\\u{e0000}"],
  ["\u{e0041}", "\\u{e0041}"],
  ["\u{e007f}", "\\u{e007f}"],
  ["\u{e0080}", "\\u{e0080}"],
  ["\u{e0100}", "\\u{e0100}"],
  ["\u{e0fff}", "\\u{e0fff}"],
];

// Just outside each range, the characters of the property left by name, and
// text that needs them: ordinary text in several scripts, and most compound
// emoji, need the marks and joiners, and U+FE0E and U+FE0F choose a symbol's
// text or emoji form.
const LEFT: readonly string[] = [
  " ",
  "~",
  "\u00a0",
  "\u00ac",
  "\u00ae",
  "\u2027",
  "\u202f",
  "\u2010",
  "\u205f",
  "\u2070",
  "\ufe10",
  "\ufff9",
  "\u{dffff}",
  "\u{e1000}",
  "\u061c",
  "\u200c",
  "\u200d",
  "\u200e",
  "\u200f",
  "\ufe0e",
  "\ufe0f",
  "é",
  "👩‍💻",
  "❤️",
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

  it("keeps the newlines and indentation of an indented value, which are JSON's own", () => {
    expect(visibleJson({ a: "\u200b" }, 2)).toBe('{\n  "a": "\\u200b"\n}');
  });

  it("writes a tag character as its two UTF-16 halves, the form JSON has for it", () => {
    expect(visibleJson("\u{e0041}")).toBe('"\\udb40\\udc41"');
  });

  it.each(LEFT)("leaves %j as it is", (character) => {
    expect(visibleJson(`a${character}b`)).toBe(JSON.stringify(`a${character}b`));
  });
});
