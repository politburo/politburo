import { describe, expect, it } from "vitest";
import { standingInstructions } from "../hook/standing-instructions.ts";
import { charterNotKeptLine, charterStandingLine, charterUnreadLine } from "./notice.ts";

// The words the standing instructions answer a line by: the line and the instructions must name the same case (#250).
const UNREAD = "this session's state can no longer be read";

function charterBullet(): string {
  const bullet = standingInstructions("politburo", "p-1")
    .split("\n")
    .find((line) => line.startsWith("- A line that begins `charter changed:`"));
  if (bullet === undefined) throw new Error("no charter bullet in the standing instructions");
  return bullet;
}

describe("the listener's charter lines and the standing instructions", () => {
  it("answer a line about a state that no longer reads by reporting in again, then reading the charter", () => {
    const bullet = charterBullet();
    const answer = bullet.slice(bullet.indexOf(`when the line says ${UNREAD}`));

    expect(bullet).toContain(`when the line says ${UNREAD}`);
    expect(answer).toContain(
      "report in again as the line says and then read it with `politburo charter --position p-1`",
    );
    expect(answer).not.toContain("with `politburo fetch-charter");
  });

  it.each([
    ["a charter fetched and not kept", charterUnreadLine(3)],
    ["a later charter standing", charterStandingLine(3)],
  ])("name that case in the line for %s while the state no longer reads", (_name, line) => {
    expect(line).toContain(UNREAD);
  });

  it("leave the plain not-kept line to fetch-charter, which runs while the state reads", () => {
    expect(charterNotKeptLine(3)).not.toContain(UNREAD);
    expect(charterNotKeptLine(3)).toContain("not kept");
    expect(charterBullet()).toContain(
      "when the line says it was not kept, with `politburo fetch-charter --position p-1`",
    );
  });
});
