import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { positionId } from "@politburo/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceId } from "../configuration/configuration.ts";
import { listenerFile, removeListener } from "./kept-listener.ts";

const SESSION = {
  server: "http://127.0.0.1:1",
  workspace: parsed(workspaceId("acme")),
  position: parsed(positionId("position-1")),
  generation: 1,
};

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("The id does not read");
  return result.value;
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "politburo-kept-listener-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** The text of a listener's file for the run `id`, as `keepListener` writes it. */
function listenerText(id: string, generation: number = SESSION.generation): string {
  const value = {
    format: 1,
    ...SESSION,
    generation,
    id,
    until: 1,
    machine: "here",
    process: 1,
    state: "listening",
    within: 75_000,
  };
  return `${JSON.stringify(value, null, 2)}\n`;
}

function keep(text: string): void {
  const file = listenerFile(home, SESSION);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** What the workspace's folder holds, but for the listener's file. */
function strays(): readonly string[] {
  return readdirSync(dirname(listenerFile(home, SESSION))).filter((name) => !name.endsWith(".listener.json"));
}

describe("taking a stopped listener's file away (#263)", () => {
  it("takes away the run's own file", async () => {
    keep(listenerText("run"));

    await removeListener({ home, session: SESSION, id: "run" });

    expect(readdirSync(dirname(listenerFile(home, SESSION)))).toEqual([]);
  });

  it("leaves a later run's file written once it read its own, which taking the file away by name would remove", async () => {
    keep(listenerText("run"));
    const later = listenerText("later");

    await removeListener({ home, session: SESSION, id: "run", afterRead: async () => keep(later) });

    expect(readFileSync(listenerFile(home, SESSION), "utf8")).toBe(later);
    expect(strays()).toEqual([]);
  });

  it("puts back a file another run kept, and one of another generation", async () => {
    for (const text of [listenerText("another-run"), listenerText("run", 2)]) {
      keep(text);

      await removeListener({ home, session: SESSION, id: "run" });

      expect(readFileSync(listenerFile(home, SESSION), "utf8")).toBe(text);
      expect(strays()).toEqual([]);
    }
  });

  it("puts back a file that does not read", async () => {
    keep("not a listener\n");

    await removeListener({ home, session: SESSION, id: "run" });

    expect(readFileSync(listenerFile(home, SESSION), "utf8")).toBe("not a listener\n");
  });

  it("leaves, rather than puts back another run's file, one written in its place once it read", async () => {
    keep(listenerText("another-run"));
    const newer = listenerText("newer");

    await removeListener({ home, session: SESSION, id: "run", afterRead: async () => keep(newer) });

    expect(readFileSync(listenerFile(home, SESSION), "utf8")).toBe(newer);
    expect(strays()).toEqual([]);
  });

  it("renames another run's file back where the file system makes no links", async () => {
    const other = listenerText("another-run");
    keep(other);
    const refused = Object.assign(new Error("operation not permitted"), { code: "EPERM", syscall: "link" });

    await removeListener({
      home,
      session: SESSION,
      id: "run",
      link: async () => {
        throw refused;
      },
    });

    expect(readFileSync(listenerFile(home, SESSION), "utf8")).toBe(other);
    expect(strays()).toEqual([]);
  });

  it("puts back another run's file when the link fails otherwise, and throws the failure", async () => {
    const other = listenerText("another-run");
    keep(other);
    const refused = Object.assign(new Error("too many links"), { code: "EMLINK", syscall: "link" });

    const removing = removeListener({
      home,
      session: SESSION,
      id: "run",
      link: async () => {
        throw refused;
      },
    });

    await expect(removing).rejects.toBe(refused);
    expect(readFileSync(listenerFile(home, SESSION), "utf8")).toBe(other);
    expect(strays()).toEqual([]);
  });

  it("does nothing when there is no file", async () => {
    await removeListener({ home, session: SESSION, id: "run" });

    expect(readdirSync(home)).toEqual([]);
  });
});
