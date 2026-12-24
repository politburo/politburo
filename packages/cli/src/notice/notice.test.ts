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
    // The unread clause runs up to the "otherwise" that hands the other lines on.
    const from = bullet.indexOf(`When the line says ${UNREAD}`);
    const answer = bullet.slice(from, bullet.indexOf("; otherwise ", from));

    expect(bullet).toContain(`When the line says ${UNREAD}`);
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

  it("answer the unread case before fetch-charter, so an agent acting on the first clause that matches reports in", () => {
    // charterUnreadLine says "not kept" too, so the fetch-charter clause must come after the unread one and only
    // otherwise: an agent that takes the first clause a line matches would run fetch-charter with no state.
    const bullet = charterBullet();
    const unread = bullet.indexOf(`When the line says ${UNREAD}`);
    const fetch = bullet.indexOf("with `politburo fetch-charter");
    expect(charterUnreadLine(3)).toContain("not kept");
    expect(unread).toBeGreaterThan(-1);
    expect(fetch).toBeGreaterThan(unread);
    expect(bullet.slice(unread, fetch)).toContain("; otherwise ");
  });
});

describe("the listener's returned: line and the standing instructions", () => {
  // Item 5 of #259's leftovers: the report-in text said a return read from its list needs nothing more, the bullet did not.
  it("say a return already read from the list report-in printed needs nothing more when the listener prints it", () => {
    const bullet = standingInstructions("politburo", "p-1")
      .split("\n")
      .find((line) => line.startsWith("- A line that begins `returned:`"));

    expect(bullet).toContain(
      "one already read from the list enrol or join printed needs nothing more when the listener prints it",
    );
  });
});

describe("the listener's server failing: line and the standing instructions", () => {
  // The second review of PR #320: a monitor's end during an outage arms a listener that counts afresh and may never
  // say the server is back, so the bullet must give a way to find out, and claim no ending of the listener ends it.
  it("have an agent that saw it run inbox until the server answers, and never take a listener's end for the outage's", () => {
    const bullet = standingInstructions("politburo", "p-1")
      .split("\n")
      .find((line) => line.startsWith("- A line that begins `server failing:`"));

    expect(bullet).toContain("counts afresh and may say nothing when the server is back");
    expect(bullet).toContain("also run `politburo inbox --position p-1` about every 15 minutes");
    expect(bullet).toContain(
      "until its first answer, empty or not, or a notice comes, whatever `server answering:` says",
    );
    expect(bullet).toContain("read and ack each notice once");
    // CodeRabbit on PR #320: the line can come from a spent token's refusal before a renewal that fails.
    expect(bullet).toContain("says the server answered again, not that mail moves");
    // The second review of 0bad346: the probe's condition must not end at that line either.
    expect(bullet).toContain("once you have seen `server failing:`, also run");
    expect(bullet).not.toContain("no `server answering:` since");
    expect(bullet).not.toMatch(/ended the outage|ended its outage/);
  });
});
