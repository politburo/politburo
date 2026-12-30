import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@politburo/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serverFrom } from "../configuration/configuration.ts";
import { harnessFrom } from "../standing/standing.ts";
import {
  CLAIM_STEP_MAX,
  CLAIM_UNCOUNTED_MAX,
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
      // It takes the id first, under the same claim, as a run does, since it keeps one only in place of its own.
      run: async (claiming: Claiming) => {
        const kept = await keeping(claiming);
        await kept.commandId("cli-9");
        return await kept.keep("cli-2", { position: "p-1" });
      },
    },
    {
      change: "forget",
      run: async (claiming: Claiming) => {
        const kept = await keeping(claiming);
        await kept.commandId("cli-9");
        await kept.forget();
      },
    },
    {
      change: "keepStandingSession",
      run: async (claiming: Claiming) =>
        await keepStandingSession(home, {
          ...standingFor(),
          session: { position: "p-1", generation: 1 },
          sent: "cli-1",
          claiming,
        }),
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

  it("leaves alone an id another run kept since, when a run forgets the one it sent (second review)", async () => {
    const a = await keeping(free);
    const b = await keeping(free);
    await a.commandId("cli-x");
    await b.commandId("cli-other");
    await a.forget();
    await (await keeping(free)).commandId("cli-y");

    await b.forget();

    const file = standingFile(home, standingFor());
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ join: { commandId: "cli-y" } });
  });

  it("leaves alone an id another run kept since, when a run keeps one in place of the one it sent (second review)", async () => {
    const a = await keeping(free);
    const b = await keeping(free);
    await a.commandId("cli-x");
    await b.commandId("cli-other");
    await a.keep("cli-y", { afterRetired: true });

    const kept = await b.keep("cli-z", { afterRetired: true });

    expect(kept).toBe("cli-y");
    const file = standingFile(home, standingFor());
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ join: { commandId: "cli-y" } });
  });

  it("keeps the id a run keeps in place of the one it sent, and one where none is kept (second review)", async () => {
    const a = await keeping(free);
    await a.commandId("cli-x");
    await a.keep("cli-y", { afterRetired: true });
    const file = standingFile(home, standingFor());
    const kept = () => JSON.parse(readFileSync(file, "utf8"));
    expect(kept()).toMatchObject({ join: { commandId: "cli-y" } });

    await a.forget();
    await a.keep("cli-z", { afterRetired: true });

    expect(kept()).toMatchObject({ join: { commandId: "cli-z" } });
  });

  it("leaves alone an id another run kept since, with what is beside it, when a run keeps the session it got (lead's ruling on PR #519)", async () => {
    const a = await keeping(free);
    await a.commandId("cli-x");
    await a.forget();
    const b = await keeping(free);
    await b.commandId("cli-y");
    await b.keep("cli-y", { afterRetired: true, position: "p-9" });

    await keepStandingSession(home, {
      ...standingFor(),
      session: { position: "p-1", generation: 1 },
      sent: a.sent,
      claiming: free,
    });

    const file = standingFile(home, standingFor());
    expect(JSON.parse(readFileSync(file, "utf8")).join).toMatchObject({
      commandId: "cli-y",
      afterRetired: true,
      position: "p-9",
      session: { position: "p-1", generation: 1 },
    });
  });

  it("takes away the id a run sent when it keeps the session it got (lead's ruling on PR #519)", async () => {
    const a = await keeping(free);
    await a.commandId("cli-x");
    await a.keep("cli-x", { position: "p-1" });

    await keepStandingSession(home, {
      ...standingFor(),
      session: { position: "p-1", generation: 1 },
      sent: a.sent,
      claiming: free,
    });

    const file = standingFile(home, standingFor());
    expect(JSON.parse(readFileSync(file, "utf8")).join).not.toHaveProperty("commandId");
    expect(JSON.parse(readFileSync(file, "utf8")).join).not.toHaveProperty("position");
  });

  it("sends the session another run kept since this one took its id, once it keeps a new id (lead's ruling on PR #519)", async () => {
    const a = await keeping(free);
    await a.commandId("cli-x");
    expect(a.own).toBeUndefined();
    // Another run of the conversation joined again meanwhile and kept the session it got.
    await keepStandingSession(home, {
      ...standingFor(),
      session: { position: "p-2", generation: 1 },
      sent: "cli-x",
      claiming: free,
    });

    await a.keep("cli-y", { afterRetired: true });

    expect(a.own).toEqual({ position: "p-2", generation: 1 });
    expect(a.body("cli-y")).toMatchObject({ session: { position: "p-2", generation: 1 } });
  });

  it("forgets the id a run sent (second review)", async () => {
    const a = await keeping(free);
    await a.commandId("cli-x");

    await a.forget();

    expect(existsSync(standingFile(home, standingFor()))).toBe(false);
  });

  it("leaves the claim of the run that took it over in place when a holder stalled past the take-over finishes (second review)", async () => {
    // A session kept, so each run's claim asks `opens`, which is how the test stalls the first holder inside it.
    await keepStandingSession(home, {
      ...standingFor(),
      session: { position: "p-1", generation: 1 },
      sent: undefined,
      claiming: free,
    });
    const claim = `${standingFile(home, standingFor())}.claim`;
    let release = () => {};
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    const first = keptByHarness(home, {
      ...standingFor(),
      invite: new Secret("an invite"),
      // Asked once on making the keeping and once under the claim, where it stalls.
      opens: async () => {
        asked += 1;
        if (asked === 2) await stalled;
        return true;
      },
      claiming: free,
    });
    const holding = (await first).commandId("cli-1");
    while (asked < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    let now = 10_000;
    let heldAfter: boolean | undefined;
    let askedSecond = 0;
    const second = await keptByHarness(home, {
      ...standingFor(),
      invite: new Secret("an invite"),
      opens: async () => {
        askedSecond += 1;
        if (askedSecond === 2) {
          // The second run holds the claim it took over: the stalled holder now finishes and lets go.
          release();
          await holding;
          heldAfter = existsSync(claim);
        }
        return true;
      },
      claiming: {
        now: () => now,
        sleep: () => {
          now += 1_000;
          return Promise.resolve();
        },
      },
    });

    await second.commandId("cli-2");

    expect(heldAfter).toBe(true);
  });

  it("ends a wait whose every step is too long to count, at the bound and not before (second review)", async () => {
    await (await keeping(free)).commandId("cli-1");
    const claim = `${standingFile(home, standingFor())}.claim`;
    const waited = async (releasedAt: number) => {
      writeFileSync(claim, "10000\n");
      let now = 10_000;
      let paused = 0;
      return await (
        await keeping({
          now: () => now,
          sleep: () => {
            paused += 1;
            now += CLAIM_STEP_MAX;
            if (paused === releasedAt) rmSync(claim);
            return Promise.resolve();
          },
        })
      ).forget();
    };

    await expect(waited(CLAIM_UNCOUNTED_MAX)).resolves.toBeUndefined();
    await expect(waited(CLAIM_UNCOUNTED_MAX + 1)).rejects.toThrow(claim);
  });

  it("counts only the slow tries in a row toward that bound, so one ordinary step starts it again (second review)", async () => {
    await (await keeping(free)).commandId("cli-1");
    const claim = `${standingFile(home, standingFor())}.claim`;
    writeFileSync(claim, "10000\n");
    let now = 10_000;
    let paused = 0;
    const kept = await keeping({
      now: () => now,
      sleep: () => {
        paused += 1;
        // Every tenth try is an ordinary step; the rest are too slow to count, more than the bound in all.
        now += paused % 10 === 0 ? 1 : CLAIM_STEP_MAX;
        if (paused === CLAIM_UNCOUNTED_MAX + 10) rmSync(claim);
        return Promise.resolve();
      },
    });

    await kept.commandId("cli-9");

    expect(paused).toBe(CLAIM_UNCOUNTED_MAX + 10);
  });

  it("claims the file by an exclusive create where the file system makes no hard links (second review)", async () => {
    await (await keeping(free)).commandId("cli-1");
    const file = standingFile(home, standingFor());
    writeFileSync(`${file}.claim`, "10000\n");
    const noLinks = () => Promise.reject(Object.assign(new Error("no links"), { code: "EPERM", syscall: "link" }));
    let paused = 0;
    const kept = await keeping({
      now: () => 10_000,
      sleep: () => {
        paused += 1;
        if (paused === 3) rmSync(`${file}.claim`);
        return Promise.resolve();
      },
      link: noLinks,
    });

    await kept.commandId("cli-9");
    await kept.forget();

    expect(paused).toBe(3);
    expect(existsSync(file)).toBe(false);
  });

  // An exclusive copy makes the claim empty and then fills it, so another run can see it empty while its holder goes
  // on: removed then as one a run left, the claim would let two runs hold it and send two ids (second review).
  // Held only while it is a plain file holding no time: the take-over cannot remove a folder or a file it cannot read,
  // so a claim like that, which no run makes, is removed at once, as it was before such a claim was held (second review).
  it("removes a claim that is a folder at its first try, so the next takes the claim, rather than waiting on it", async () => {
    const file = standingFile(home, standingFor());
    mkdirSync(join(`${file}.claim`, "in-the-way"), { recursive: true });
    let paused = 0;
    const kept = await keeping({
      now: () => 10_000,
      sleep: () => {
        paused += 1;
        return Promise.resolve();
      },
    });

    expect(await kept.commandId("cli-1")).toEqual({ commandId: "cli-1", earlier: false });
    expect(paused).toBe(1);
  });

  it.each([
    ["empty", ""],
    ["part-written", "17670"],
  ])(
    "waits on a claim that holds no time yet, %s, where the file system makes no hard links, rather than removing it (second review)",
    async (_, text) => {
      await (await keeping(free)).commandId("cli-1");
      const file = standingFile(home, standingFor());
      writeFileSync(`${file}.claim`, text);
      const noLinks = () => Promise.reject(Object.assign(new Error("no links"), { code: "EPERM", syscall: "link" }));
      const seen: boolean[] = [];
      const kept = await keeping({
        now: () => 10_000,
        sleep: () => {
          seen.push(existsSync(`${file}.claim`));
          if (seen.length === 3) rmSync(`${file}.claim`);
          return Promise.resolve();
        },
        link: noLinks,
      });

      expect(await kept.commandId("cli-9")).toEqual({ commandId: "cli-1", earlier: true });
      expect(seen).toEqual([true, true, true]);
    },
  );
});

it("never removes a watched claim when taking its companion claim fails", async () => {
  const claim = join(home, "file.claim");
  writeFileSync(claim, "123\n");
  const identity = await claimIdentity(claim);
  if (identity === undefined) throw new Error("Missing claim");
  const denied = Object.assign(new Error("copy denied"), { code: "EPERM", syscall: "copyfile" });
  await expect(
    takeOver({
      claim,
      taking: `${claim}.taking`,
      identity,
      now: 10_000,
      link: async () => {
        throw denied;
      },
    }),
  ).rejects.toBe(denied);
  expect(await claimIdentity(claim)).toBe(identity);
});
