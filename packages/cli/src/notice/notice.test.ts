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
    // The unread clause runs up to the fetch-charter that only a line naming it is answered by.
    const from = bullet.indexOf(`When the line says ${UNREAD}`);
    const answer = bullet.slice(from, bullet.indexOf(", or with `politburo fetch-charter", from));

    expect(bullet).toContain(`When the line says ${UNREAD}`);
    expect(answer).toContain(
      "no command runs, the listener included, until you report in again as the line says; then, as for any other line, read it with `politburo charter --position p-1`",
    );
    expect(bullet).toContain("charter changed:` says your role charter changed, and needs no ack.");
    expect(answer).not.toContain("with `politburo fetch-charter");
  });

  it.each([
    ["a charter fetched and not kept", charterUnreadLine(3, "politburo")],
    ["a later charter standing", charterStandingLine(3, "politburo")],
  ])("name that case in the line for %s while the state no longer reads", (_name, line) => {
    expect(line).toContain(UNREAD);
  });

  it("leave the plain not-kept line to fetch-charter, which runs while the state reads", () => {
    expect(charterNotKeptLine(3)).not.toContain(UNREAD);
    expect(charterNotKeptLine(3)).toContain("not kept");
    expect(charterNotKeptLine(3)).toContain("the fetch-charter command");
    expect(charterBullet()).toContain(
      "or with `politburo fetch-charter --position p-1` when the line names that command",
    );
  });

  it("answer the unread case before fetch-charter, so an agent acting on the first clause that matches reports in", () => {
    // charterUnreadLine says "not kept" too, so the fetch-charter clause must come after the unread one and be
    // met only by a line naming that command: an agent that takes the first clause a line matches would run
    // fetch-charter with no state.
    const bullet = charterBullet();
    const unread = bullet.indexOf(`When the line says ${UNREAD}`);
    const fetch = bullet.indexOf("with `politburo fetch-charter");
    expect(charterUnreadLine(3, "politburo")).toContain("not kept");
    expect(charterUnreadLine(3, "politburo")).not.toContain("fetch-charter");
    expect(charterStandingLine(3, "politburo")).not.toContain("fetch-charter");
    expect(unread).toBeGreaterThan(-1);
    expect(fetch).toBeGreaterThan(unread);
  });
});

describe("the listener's returned: line and the standing instructions", () => {
  // Item 5 of #259's leftovers, and the second review of PR #320: a return is read once, wherever it is listed.
  it("say a return is read once, whether the listener prints it or inbox lists it, and never acked", () => {
    const bullet = standingInstructions("politburo", "p-1")
      .split("\n")
      .find((line) => line.startsWith("- A line that begins `returned:`"));

    expect(bullet).toContain("or one `inbox` lists ending in `returned`");
    expect(bullet).toContain(
      "read it once with `politburo fetch-return <delivery> --position p-1`, which says why it came back, never ack it",
    );
  });
});

describe("the listener's server failing: line and the standing instructions", () => {
  // The second review of PR #320: a monitor's end during an outage arms a listener that counts afresh and may never
  // say the server is back, so the bullet gives a way to find out, and the probe's condition is not that line's.
  it("have an agent that saw it run inbox until it lists, whatever server answering: says, and point to inbox's help", () => {
    const bullet = standingInstructions("politburo", "p-1")
      .split("\n")
      .find((line) => line.startsWith("- Lines that begin `server failing:`"));

    expect(bullet).toContain(
      "Once you have seen `server failing:`, also run `politburo inbox --position p-1` about every 15 minutes, whatever `server answering:` says, until it lists, empty or not, as `inbox --help` says",
    );
    // `draining:` and `charter changed:` can come from a token's renewal or a charter left due, before any receive
    // has worked (the second review of PR #325), and a notice or a return the listener's catch-up prints again
    // (the second review of PR #532), so only inbox listing ends the probe.
    expect(bullet).not.toContain("or the listener prints");
    expect(bullet).not.toContain("a line of another kind");
    expect(bullet).toContain("as `inbox --help` says");
    expect(bullet).not.toContain("no `server answering:` since");
    expect(bullet).not.toMatch(/ended the outage|ended its outage/);
  });
});
