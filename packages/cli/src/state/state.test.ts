import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHARTER_FORMAT,
  charterFile,
  charterKeepingFix,
  type KeptCharters,
  keepCharters,
  readCharters,
} from "./kept-charter.ts";
import {
  findState,
  parseState,
  readState,
  type SessionState,
  type StoredState,
  stateFile,
  writeState,
} from "./state.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "politburo-state-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const STORED: StoredState = {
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

/** State as a command holds it, its tokens wrapped. */
function held(stored: StoredState): SessionState {
  const state = parseState(stored);
  if (!state.ok) throw new Error("Not state");
  return state.value;
}

const STATE: SessionState = held(STORED);

// A Secret equals any other under toEqual, so a result is compared with its tokens revealed.
function revealed<E>(
  result: { readonly ok: true; readonly value: SessionState } | { readonly ok: false; readonly error: E },
) {
  if (!result.ok) return result;
  const { sessionToken, mailboxToken, ...rest } = result.value;
  return {
    ok: true,
    value: {
      ...rest,
      sessionToken: sessionToken.reveal(),
      mailboxToken: { ...mailboxToken, text: mailboxToken.text.reveal() },
    },
  };
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("writing state", () => {
  it("writes one file per workspace and position, mode 600 in folders of mode 700, and reads it back", async () => {
    const home = join(root, "home");

    const file = await writeState(home, STATE);

    expect(file).toBe(join(home, "sessions", "acme", "lead-1.json"));
    expect([mode(file), mode(join(home, "sessions", "acme")), mode(join(home, "sessions")), mode(home)]).toEqual([
      0o600, 0o700, 0o700, 0o700,
    ]);
    expect(revealed(await readState(file))).toEqual({ ok: true, value: STORED });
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

  it("keeps the charters beside the state, mode 600 in folders of 700 whatever the umask, where findState passes them over", async () => {
    const home = join(root, "home");
    mkdirSync(home, { mode: 0o700 });
    const kept = {
      format: CHARTER_FORMAT,
      server: STORED.server,
      workspace: STORED.workspace,
      position: STORED.position,
      generation: STORED.generation,
      charters: [{ topology: "build", version: 1, text: "You are the lead." }],
    };
    const before = process.umask(0o277);
    try {
      const file = charterFile(home, kept);
      expect(
        (
          await keepCharters({
            home,
            incoming: kept,
            source: "report-in",
            claiming: { now: Date.now, sleep: async () => {} },
          })
        ).failure,
      ).toBeUndefined();
      expect(file).toBe(join(home, "sessions", "acme", "lead-1.charter.json"));
      expect([mode(file), mode(join(home, "sessions")), mode(join(home, "sessions", "acme"))]).toEqual([
        0o600, 0o700, 0o700,
      ]);
    } finally {
      process.umask(before);
    }
    await writeState(home, STATE);
    expect(await readCharters(home, STATE)).toEqual({ ok: true, value: kept });
    expect(await readCharters(home, { ...STATE, server: "https://other.example.org" })).toEqual({
      ok: false,
      error: { code: "charter_other_session" },
    });
    expect(revealed(await findState({ home, workspace: "acme", position: undefined }))).toEqual(
      revealed({ ok: true, value: STATE }),
    );
    await expect(
      keepCharters({
        home,
        incoming: { ...kept, charters: [] },
        source: "report-in",
        claiming: { now: Date.now, sleep: async () => {} },
      }),
    ).rejects.toThrow("do not read");
  });

  function charter(version: number, text: string): KeptCharters {
    const { server, workspace, position, generation } = STATE;
    return {
      format: CHARTER_FORMAT,
      server,
      workspace,
      position,
      generation,
      charters: [{ topology: "build", version, text }],
    };
  }

  it.each([
    ["a newer version even without a sequence", { ...charter(1, "First"), handoverSequence: 8 }, charter(2, "Second")],
    ["the incoming text when neither answer has a sequence", charter(1, "First"), charter(1, "Second")],
  ] as const)("keeps %s", async (_, before, after) => {
    await writeState(root, STATE);
    const claiming = { now: Date.now, sleep: async () => {} };
    await keepCharters({ home: root, incoming: before, source: "fetch", claiming });
    expect(await readCharters(root, STATE)).toEqual({ ok: true, value: before });
    await keepCharters({ home: root, incoming: after, source: "fetch", claiming });
    expect(await readCharters(root, STATE)).toEqual({ ok: true, value: after });
  });

  it("refuses to write an earlier generation over a later state with no charter", async () => {
    await writeState(root, held({ ...STORED, generation: 2 }));
    const incoming = charter(1, "Earlier");
    const result = await keepCharters({
      home: root,
      incoming,
      source: "report-in",
      claiming: { now: Date.now, sleep: async () => {} },
    });
    expect(result.failure).toBeUndefined();
    expect(await readCharters(root, STATE)).toEqual({ ok: false, error: { code: "charter_absent" } });
  });

  it("does not write if neither the link nor the exclusive copy can take the charter claim", async () => {
    await writeState(root, STATE);
    const incoming = charter(1, "Earlier");
    const denied = async () => {
      throw Object.assign(new Error("denied"), { code: "EPERM", syscall: "copyfile" });
    };
    const result = await keepCharters({
      home: root,
      incoming,
      source: "fetch",
      claiming: { now: Date.now, sleep: async () => {}, link: denied, copy: denied },
    });
    expect(result.failure).toMatchObject({ code: "EPERM" });
    expect(await readCharters(root, STATE)).toEqual({ ok: false, error: { code: "charter_absent" } });
  });

  it.each(["fetch", "report-in"] as const)(
    "cannot rename a stalled %s over the charter that took its claim",
    async (source) => {
      await writeState(root, STATE);
      const earlier = { ...charter(1, "Earlier"), handoverSequence: 20 };
      const later = { ...charter(1, "Later"), handoverSequence: 30 };
      let now = 1000;
      const claiming = {
        now: () => now,
        sleep: async () => {
          now += 1000;
        },
      };
      const stalled = await keepCharters({
        home: root,
        incoming: earlier,
        source,
        claiming,
        beforeCommit: async () => {
          // Paused after comparing, even after the file has synced, until
          // another process has taken the claim and finished its own write.
          const winner = await keepCharters({ home: root, incoming: later, source: "fetch", claiming });
          expect(now).toBeGreaterThan(11000);
          expect(winner.failure).toBeUndefined();
          expect(await readCharters(root, STATE)).toEqual({ ok: true, value: later });
        },
      });
      expect(await readCharters(root, STATE)).toEqual({ ok: true, value: later });
      expect(stalled.standing).toEqual(later);
      expect(charterKeepingFix(stalled.failure)).toContain("Wait for it to finish");
    },
  );

  it("waits for a concurrent charter writer, then reads and compares under its own claim", async () => {
    const home = join(root, "shared");
    await writeState(home, STATE);
    const { server, workspace, position, generation } = STATE;
    const later = {
      format: CHARTER_FORMAT,
      server,
      workspace,
      position,
      generation,
      handoverSequence: 8,
      charters: [{ topology: "build", version: 1, text: "Later." }],
    };
    const earlier = { ...later, handoverSequence: 7, charters: [{ topology: "build", version: 1, text: "Earlier." }] };
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired = () => {};
    const claimed = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const first = keepCharters({
      home,
      incoming: later,
      source: "fetch",
      claiming: {
        now: Date.now,
        sleep: async () => {},
        link: async (made, claim) => {
          await link(made, claim);
          acquired();
          await held;
        },
      },
    });
    await claimed;
    let waited = false;
    const second = await keepCharters({
      home,
      incoming: earlier,
      source: "fetch",
      claiming: {
        now: Date.now,
        sleep: async () => {
          waited = true;
          release();
          await first;
        },
      },
    });
    expect(waited).toBe(true);
    expect(second.standing).toEqual(later);
    expect(await readCharters(home, STATE)).toEqual({ ok: true, value: later });
  });

  it("replaces the position's state whole and leaves no file beside it", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    await writeState(home, held({ ...STORED, position: "worker-1", key: "payments/worker" }));

    const file = await writeState(home, held({ ...STORED, generation: 2, sessionToken: "lead-1.2.mac" }));

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...STORED, generation: 2, sessionToken: "lead-1.2.mac" });
    expect(readdirSync(join(home, "sessions", "acme")).sort()).toEqual(["lead-1.json", "worker-1.json"]);
  });

  it("throws rather than write what it could not read back", async () => {
    // The brand keeps a position that is not an id out at compile time; Object.assign's
    // intersection type lets a test pass one anyway, as untyped JSON spread in could.
    const escaping = Object.assign({}, STATE, { position: "../escape" });
    for (const state of [escaping, { ...STATE, generation: 0 }]) {
      await expect(writeState(join(root, "home"), state)).rejects.toThrow();
    }
    expect(() => statSync(join(root, "home", "sessions"))).toThrow();
    expect(() => statSync(join(root, "home", "escape.json"))).toThrow();
  });
});

describe("reading state", () => {
  it("parses only the current format, with ids where ids belong", () => {
    expect(parseState(STORED).ok).toBe(true);
    expect(parseState(STATE).ok).toBe(false);
    for (const broken of [
      { ...STORED, format: 2 },
      { ...STORED, position: "../lead" },
      { ...STORED, workspace: "" },
      { ...STORED, topology: "has space" },
      { ...STORED, generation: 0 },
      { ...STORED, cursor: -1 },
      { ...STORED, sessionToken: "" },
      { ...STORED, extra: true },
    ]) {
      expect(parseState(broken)).toEqual({ ok: false, error: { code: "state_invalid" } });
    }
  });

  it("gives an error, not a crash, for a file it may not read or a folder where the file should be", async () => {
    const file = join(root, "state.json");
    mkdirSync(file);
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_unreadable", file } });
    const home = join(root, "home");
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(join(home, "sessions", "acme"), "a file where the workspace's folder should be");
    expect(await findState({ home, workspace: "acme", position: undefined })).toEqual({
      ok: false,
      error: { code: "state_unreadable", file: join(home, "sessions", "acme") },
    });
  });

  it("gives an error, not a crash, for a file that is absent, not JSON or not state", async () => {
    const file = join(root, "state.json");
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_absent", file } });
    writeFileSync(file, "{ not json");
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_unreadable", file } });
    writeFileSync(file, JSON.stringify({ ...STORED, format: 0 }));
    expect(await readState(file)).toEqual({ ok: false, error: { code: "state_unreadable", file } });
  });
});

describe("finding the state a command acts as", () => {
  it("uses the only state in the workspace without asking", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    await writeState(home, held({ ...STORED, workspace: "other", position: "other-1" }));

    expect(revealed(await findState({ home, workspace: "acme", position: undefined }))).toEqual({
      ok: true,
      value: STORED,
    });
  });

  it("asks which when there are several, and uses the one named", async () => {
    const home = join(root, "home");
    const worker = { ...STORED, position: "worker-1", key: "payments/worker" };
    await writeState(home, STATE);
    await writeState(home, held(worker));

    expect(await findState({ home, workspace: "acme", position: undefined })).toEqual({
      ok: false,
      error: { code: "state_ambiguous", positions: ["lead-1", "worker-1"] },
    });
    expect(revealed(await findState({ home, workspace: "acme", position: "worker-1" }))).toEqual({
      ok: true,
      value: worker,
    });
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
    expect(await findState({ home, workspace: "acme", position: "..\\acme\\lead-1" })).toEqual({
      ok: false,
      error: { code: "state_position_invalid" },
    });
    // A name with a slash is a key, matched against what each state keeps and never made into a path.
    expect(await findState({ home, workspace: "acme", position: "../acme/lead-1" })).toEqual({
      ok: false,
      error: { code: "state_key_unknown" },
    });
  });

  it("finds the one state whose position has the key named (#374)", async () => {
    const home = join(root, "home");
    const worker = { ...STORED, position: "worker-1", key: "payments/worker" };
    await writeState(home, STATE);
    await writeState(home, held(worker));

    expect(revealed(await findState({ home, workspace: "acme", position: "payments/worker" }))).toEqual({
      ok: true,
      value: worker,
    });
    expect(await findState({ home, workspace: "acme", position: "payments/nobody" })).toEqual({
      ok: false,
      error: { code: "state_key_unknown" },
    });
  });

  it("asks which by id when two states keep the key, and passes over a state that does not read", async () => {
    const home = join(root, "home");
    const later = { ...STORED, position: "lead-2" };
    await writeState(home, STATE);
    await writeState(home, held(later));
    writeFileSync(join(home, "sessions", "acme", "lead-0.json"), "{}");

    expect(await findState({ home, workspace: "acme", position: "payments/lead" })).toEqual({
      ok: false,
      error: { code: "state_key_ambiguous", key: "payments/lead", positions: ["lead-1", "lead-2"] },
    });
    rmSync(stateFile(home, { workspace: "acme", position: "lead-2" }));
    expect(revealed(await findState({ home, workspace: "acme", position: "payments/lead" }))).toEqual({
      ok: true,
      value: STORED,
    });
  });

  it("answers with the state that does not read when no state that reads keeps the key, since it may be the one named", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    writeFileSync(join(home, "sessions", "acme", "lead-0.json"), "{}");
    writeFileSync(join(home, "sessions", "acme", "lead-9.json"), "not json");

    expect(await findState({ home, workspace: "acme", position: "payments/worker" })).toEqual({
      ok: false,
      error: { code: "state_unreadable", file: stateFile(home, { workspace: "acme", position: "lead-0" }) },
    });
    rmSync(stateFile(home, { workspace: "acme", position: "lead-0" }));
    rmSync(stateFile(home, { workspace: "acme", position: "lead-9" }));
    expect(await findState({ home, workspace: "acme", position: "payments/worker" })).toEqual({
      ok: false,
      error: { code: "state_key_unknown" },
    });
  });

  it("passes over a file whose name is not a position id", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    writeFileSync(join(home, "sessions", "acme", ".json"), "{}");
    writeFileSync(join(home, "sessions", "acme", "not an id.json"), "{}");

    expect(revealed(await findState({ home, workspace: "acme", position: undefined }))).toEqual({
      ok: true,
      value: STORED,
    });
  });

  it("refuses state found under another workspace's or position's name", async () => {
    const home = join(root, "home");
    await writeState(home, STATE);
    const kept = readFileSync(stateFile(home, { workspace: "acme", position: "lead-1" }), "utf8");
    mkdirSync(join(home, "sessions", "other"), { recursive: true });
    writeFileSync(join(home, "sessions", "other", "lead-1.json"), kept);
    writeFileSync(join(home, "sessions", "acme", "worker-1.json"), kept);

    expect(await findState({ home, workspace: "other", position: undefined })).toEqual({
      ok: false,
      error: { code: "state_unreadable", file: join(home, "sessions", "other", "lead-1.json") },
    });
    expect(await findState({ home, workspace: "acme", position: "worker-1" })).toEqual({
      ok: false,
      error: { code: "state_unreadable", file: join(home, "sessions", "acme", "worker-1.json") },
    });
  });
});
