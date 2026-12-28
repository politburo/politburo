import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@politburo/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serverFrom } from "../configuration/configuration.ts";
import { harnessFrom } from "../standing/standing.ts";
import {
  type Claiming,
  claimIdentity,
  keepStandingSession,
  keptByHarness,
  type StandingFor,
  standingFile,
  takeOver,
} from "./kept-standing.ts";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "politburo-kept-standing-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function standingFor(): StandingFor {
  const server = serverFrom({
    env: { POLITBURO_URL: "http://127.0.0.1:9", POLITBURO_WORKSPACE: "acme" },
    url: undefined,
    workspace: undefined,
  });
  const harness = harnessFrom({ CLAUDE_CODE_SESSION_ID: "conversation-1" });
  if (!server.ok || harness === undefined) throw new Error("The test's server and harness id parse");
  return { server: server.value, topology: "build", harness };
}

const free: Claiming = { now: () => 10_000, sleep: () => Promise.resolve() };

const keeping = async (claiming: Claiming) =>
  await keptByHarness(home, {
    ...standingFor(),
    invite: new Secret("an invite"),
    opens: () => Promise.resolve(true),
    claiming,
  });

describe("a standing join's file", () => {
  // Each change is made while another run holds the claim, which it lets go at the third pause: the file must read as
  // it was at every pause, so a change made without the claim, which would write over that run's, fails here.
  it.each([
    {
      change: "keep",
      run: async (claiming: Claiming) => await (await keeping(claiming)).keep("cli-2", { position: "p-1" }),
    },
    { change: "forget", run: async (claiming: Claiming) => await (await keeping(claiming)).forget() },
    {
      change: "keepStandingSession",
      run: async (claiming: Claiming) =>
        await keepStandingSession(home, { ...standingFor(), session: { position: "p-1", generation: 1 }, claiming }),
    },
  ])("is changed by $change only under the join's claim (issue #516, second review)", async ({ run }) => {
    await (await keeping(free)).commandId("cli-1");
    const file = standingFile(home, standingFor());
    const read = () => (existsSync(file) ? readFileSync(file, "utf8") : "absent");
    const before = read();
    writeFileSync(`${file}.claim`, "10000\n");
    const seen: string[] = [];

    await run({
      now: () => 10_000,
      sleep: () => {
        seen.push(read());
        if (seen.length === 3) rmSync(`${file}.claim`);
        return Promise.resolve();
      },
    });

    expect(seen).toEqual([before, before, before]);
    expect(read()).not.toBe(before);
  });

  it("is not changed by taking over a claim that was made again after it was watched (second review)", async () => {
    const claim = `${standingFile(home, standingFor())}.claim`;
    await (await keeping(free)).commandId("cli-1");
    writeFileSync(claim, "0\n");
    const watched = await claimIdentity(claim);
    if (watched === undefined) throw new Error("The claim is there");
    // Another run took the watched claim over, and a third made a claim of its own in its place.
    rmSync(claim);
    writeFileSync(claim, "10000\n");

    expect(await takeOver({ claim, taking: `${claim}.taking`, identity: watched, now: 10_000 })).toBe(true);
    expect(readFileSync(claim, "utf8")).toBe("10000\n");
  });
});
