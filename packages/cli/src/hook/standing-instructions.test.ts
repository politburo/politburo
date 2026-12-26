import { describe, expect, it } from "vitest";
import { positionName } from "./standing-instructions.ts";

describe("positionName", () => {
  // A kept key is read as any string, and every line built with this goes to an agent's context and a terminal.
  it("names a position by its key first with its id beside it, the key's controls escaped (#374)", () => {
    expect(positionName({ position: "effee576", key: "app/workers-1" })).toBe("app/workers-1 (id effee576)");
    expect(positionName({ position: "effee576", key: "app/\u001b[2Jw\u009bx\u007fy" })).toBe(
      "app/\\x1b[2Jw\\u009bx\\x7fy (id effee576)",
    );
  });
});
