import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dropStop, keepStop, readStop, withFileClaim } from "./kept-heartbeat.ts";
import { parseState } from "./state.ts";

const parsed = parseState({
  format: 1,
  server: "https://politburo.example.org",
  workspace: "acme",
  topology: "build",
  position: "lead-1",
  key: "payments/lead",
  team: "payments",
  role: "lead",
  generation: 1,
  sessionToken: "lead-1.1.mac",
  mailboxToken: { text: "lead-1.1.10000.mac", validUntil: 3_610_000 },
  cursor: 4,
});
if (!parsed.ok) throw new Error("Not state");
const SESSION = parsed.value;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "politburo-kept-stop-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("dropping a kept stop (#455)", () => {
  it("takes away a stop of the code given", async () => {
    await keepStop({ home, session: SESSION, code: "workspace_closed" });

    await dropStop({ home, session: SESSION, code: "workspace_closed" });

    expect(await readStop(home, SESSION)).toBeUndefined();
  });

  it("leaves a stop of another code, which a later session's call may have kept while this one's was out", async () => {
    await keepStop({ home, session: SESSION, code: "session_replaced" });

    await dropStop({ home, session: SESSION, code: "workspace_closed" });

    expect((await readStop(home, SESSION))?.code).toBe("session_replaced");
  });
});

describe("letting go of a claim (#516)", () => {
  it("does not run a required claim's write when the exclusive copy also fails", async () => {
    let wrote = false;
    const denied = Object.assign(new Error("copy denied"), { code: "EPERM", syscall: "copyfile" });
    await expect(
      withFileClaim({
        claim: join(home, "file.claim"),
        now: 10000,
        interval: Number.POSITIVE_INFINITY,
        required: true,
        link: async () => {
          throw denied;
        },
        decide: async () => {
          wrote = true;
        },
      }),
    ).rejects.toBe(denied);
    expect(wrote).toBe(false);
  });

  // Where a file system reuses a removed file's inode and keeps its time in whole seconds, a claim made in place of
  // this one can show the same device, inode and time: its text is what then tells it apart (second review).
  it("leaves in place a claim made where its own was, with the same device, inode and time but other text", async () => {
    const claim = join(home, "file.claim");
    const at = new Date(1_000_000_000_000);

    await withFileClaim({
      claim,
      now: 10_000,
      interval: Number.POSITIVE_INFINITY,
      link: async (made, to) => {
        await link(made, to);
        utimesSync(to, at, at);
      },
      decide: () => {
        const before = lstatSync(claim, { bigint: true });
        writeFileSync(claim, "20000\n");
        utimesSync(claim, at, at);
        const after = lstatSync(claim, { bigint: true });
        expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
        return Promise.resolve();
      },
    });

    expect(existsSync(claim) && readFileSync(claim, "utf8")).toBe("20000\n");
  });
});
