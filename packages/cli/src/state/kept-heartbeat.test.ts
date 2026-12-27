import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dropStop, keepStop, readStop } from "./kept-heartbeat.ts";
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
