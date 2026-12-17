import { describe, expect, it } from "vitest";
import { parseOptions, SERVER_OPTIONS } from "./arguments.ts";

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
