import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findState, parseState, readState, type SessionState, stateFile, writeState } from "./state.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "politburo-state-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const STATE: SessionState = {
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
};

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("writing state", () => {
  it("writes one file per workspace and position, mode 600 in folders of mode 700, and reads it back", async () => {
    const home = join(root, "home");

    const file = await writeState(home, STATE);

    expect(file).toBe(join(home, "sessions", "acme", "lead-1.json"));
    expect([mode(file), mode(join(home, "sessions", "acme")), mode(join(home, "sessions")), mode(home)]).toEqual([
      0o600, 0o700, 0o700, 0o700,
    ]);
    expect(await readState(file)).toEqual({ ok: true, value: STATE });
  });

  it("sets the CLI's own folders to 700 when they exist with another mode, and leaves a home that exists alone", async () => {
    const home = join(root, "home");
    mkdirSync(join(home, "sessions", "acme"), { recursive: true });
    for (const folder of [home, join(home, "sessions"), join(home, "sessions", "acme")]) chmodSync(folder, 0o755);

    await writeState(home, STATE);

    expect([mode(home), mode(join(home, "sessions")), mode(join(home, "sessions", "acme"))]).toEqual([
      0o755, 0o700, 0o700,
    ]);
  });

  it("is mode 600 in folders of 700 whatever the umask, though a umask can only narrow a mode given", async () => {
    const home = join(root, "home");
    mkdirSync(home, { mode: 0o700 });
    const before = process.umask(0o277);
    try {
      const file = await writeState(home, STATE);
      expect([mode(file), mode(join(home, "sessions")), mode(join(home, "sessions", "acme"))]).toEqual([
        0o600, 0o700, 0o700,
      ]);
    } finally {
      process.umask(before);
    }
  });

  it("replaces the position's state whole and leaves no file beside it", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    await writeState(home, { ...STATE, position: "worker-1", key: "payments/worker" });

    const file = await writeState(home, { ...STATE, generation: 2, sessionToken: "lead-1.2.mac" });

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...STATE, generation: 2, sessionToken: "lead-1.2.mac" });
    expect(readdirSync(join(home, "sessions", "acme")).sort()).toEqual(["lead-1.json", "worker-1.json"]);
  });

  it("throws rather than write what it could not read back", async () => {
    await expect(writeState(join(root, "home"), { ...STATE, position: "../escape" })).rejects.toThrow();
    expect(() => statSync(join(root, "home", "sessions", "escape.json"))).toThrow();
  });
});

describe("reading state", () => {
  it("parses only the current format, with ids where ids belong", () => {
    expect(parseState(STATE).ok).toBe(true);
    for (const broken of [
      { ...STATE, format: 2 },
      { ...STATE, position: "../lead" },
      { ...STATE, workspace: "" },
      { ...STATE, topology: "has space" },
      { ...STATE, generation: 0 },
      { ...STATE, cursor: -1 },
      { ...STATE, sessionToken: "" },
      { ...STATE, extra: true },
    ]) {
      expect(parseState(broken)).toEqual({ ok: false, error: { code: "state_invalid" } });
    }
  });

  it("gives an error, not a crash, for a file that is absent, not JSON or not state", async () => {
    const file = join(root, "state.json");
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_absent", file } });
    writeFileSync(file, "{ not json");
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_unreadable", file } });
    writeFileSync(file, JSON.stringify({ ...STATE, format: 0 }));
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_unreadable", file } });
  });
});

describe("finding the state a command acts as", () => {
  it("uses the only state in the workspace without asking", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    await writeState(home, { ...STATE, workspace: "other", position: "other-1" });

    expect(await findState({ home, workspace: "acme", position: undefined })).toEqual({ ok: true, value: STATE });
  });

  it("asks which when there are several, and uses the one named", async () => {
    const home = join(root, "home");
    const worker = { ...STATE, position: "worker-1", key: "payments/worker" };
    await writeState(home, STATE);
    await writeState(home, worker);

    expect(await findState({ home, workspace: "acme", position: undefined })).toEqual({
      ok: false,
      error: { code: "state_ambiguous", positions: ["lead-1", "worker-1"] },
    });
    expect(await findState({ home, workspace: "acme", position: "worker-1" })).toEqual({ ok: true, value: worker });
  });

  it("is absent with no state, and refuses a named position that is not an id", async () => {
    const home = join(root, "home");
    expect(await findState({ home, workspace: "acme", position: undefined })).toEqual({
      ok: false,
      error: { code: "state_absent", file: join(home, "sessions", "acme") },
    });
    await writeState(home, STATE);
    expect(await findState({ home, workspace: "acme", position: "nobody" })).toEqual({
      ok: false,
      error: { code: "state_absent", file: stateFile(home, { workspace: "acme", position: "nobody" }) },
    });
    expect(await findState({ home, workspace: "acme", position: "../acme/lead-1" })).toEqual({
      ok: false,
      error: { code: "state_position_invalid" },
    });
  });
});
