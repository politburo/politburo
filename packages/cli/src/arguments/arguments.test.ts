import { describe, expect, it } from "vitest";
import { parseOptions, parseOptionsAndMaybeOne, parseOptionsAndOne, SERVER_OPTIONS } from "./arguments.ts";

describe("a command's options", () => {
  it("reads the options by their types", () => {
    expect(parseOptions(["--url", "https://example.org", "--json"], SERVER_OPTIONS)).toEqual({
      ok: true,
      value: { url: "https://example.org", json: true },
    });
  });

  it("refuses an argument without repeating it", () => {
    const parsed = parseOptions(["pasted-secret"], SERVER_OPTIONS);
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain("pasted-secret");
  });

  it("names an unknown long option, never its value", () => {
    expect(parseOptions(["--code=pasted-secret"], SERVER_OPTIONS)).toEqual({
      ok: false,
      error: { code: "usage", message: "An unknown option: --code." },
    });
  });

  it("names no option that holds anything but lower-case letters and dashes, which could be a secret", () => {
    for (const given of ["--abcdeF0x9", "--abc.def", "--abc_def"]) {
      expect(parseOptions([given], SERVER_OPTIONS)).toEqual({
        ok: false,
        error: { code: "usage", message: "An unknown option." },
      });
    }
  });

  it("names no short option, which could be a secret pasted after a dash", () => {
    const parsed = parseOptions(["-pasted-secret"], SERVER_OPTIONS);
    expect(parsed).toEqual({ ok: false, error: { code: "usage", message: "An unknown option." } });
  });

  it("says how to give a value that starts with a dash, which the parser reads as another option", () => {
    expect(parseOptions(["--url", "-x"], SERVER_OPTIONS)).toEqual({
      ok: false,
      error: { code: "usage", message: "--url has a value that starts with '-': give it as --url=<value>." },
    });
    expect(parseOptions(["--url=-x"], SERVER_OPTIONS)).toEqual({ ok: true, value: { url: "-x" } });
  });

  it("refuses an option missing its value, or a flag given one", () => {
    expect(parseOptions(["--url"], SERVER_OPTIONS)).toEqual({
      ok: false,
      error: { code: "usage", message: "--url is missing its value, or has one it does not take." },
    });
    const flag = parseOptions(["--json=pasted-secret"], SERVER_OPTIONS);
    expect(flag.ok).toBe(false);
    expect(JSON.stringify(flag)).not.toContain("pasted-secret");
  });
});

describe("a command that takes one argument", () => {
  it("reads the options and the argument, wherever it stands", () => {
    for (const args of [
      ["d-1", "--json"],
      ["--json", "d-1"],
      ["--json", "--", "d-1"],
    ]) {
      expect(parseOptionsAndOne({ args, options: SERVER_OPTIONS, what: "a delivery id" })).toEqual({
        ok: true,
        value: { values: { json: true }, argument: "d-1" },
      });
    }
  });

  it("refuses none, or more than one, without repeating any", () => {
    const message = "This command takes one argument, a delivery id, and a secret is never given as one.";
    expect(parseOptionsAndOne({ args: [], options: SERVER_OPTIONS, what: "a delivery id" })).toEqual({
      ok: false,
      error: { code: "usage", message },
    });
    const two = parseOptionsAndOne({ args: ["d-1", "pasted-secret"], options: SERVER_OPTIONS, what: "a delivery id" });
    expect(two).toEqual({ ok: false, error: { code: "usage", message } });
  });

  it("reads none or one argument where the options can stand in for it, and refuses two without repeating either", () => {
    const what = "a position id";
    expect(parseOptionsAndMaybeOne({ args: ["--json"], options: SERVER_OPTIONS, what })).toEqual({
      ok: true,
      value: { values: { json: true }, argument: undefined },
    });
    expect(parseOptionsAndMaybeOne({ args: ["p-1"], options: SERVER_OPTIONS, what })).toEqual({
      ok: true,
      value: { values: {}, argument: "p-1" },
    });
    expect(parseOptionsAndMaybeOne({ args: ["p-1", "pasted-secret"], options: SERVER_OPTIONS, what })).toEqual({
      ok: false,
      error: {
        code: "usage",
        message: "This command takes at most one argument, a position id, and a secret is never given as one.",
      },
    });
  });

  it("refuses an unknown option as a command with no argument does", () => {
    expect(
      parseOptionsAndOne({ args: ["d-1", "--code=pasted-secret"], options: SERVER_OPTIONS, what: "a delivery id" }),
    ).toEqual({
      ok: false,
      error: { code: "usage", message: "An unknown option: --code." },
    });
  });
});
