import type { Secret } from "@politburo/core";
import { afterEach, expect, it, vi } from "vitest";
import { CALL_TIMEOUT_DEFAULT } from "../client/client.ts";
import { thisMachine } from "../machine/machine.ts";
import { run } from "../run/run.ts";

const origin = "https://example.invalid";
const path = `/sign-in?token=${"a".repeat(32)}`;
const owner = "synthetic-owner".repeat(3);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function command(args: string[], token = owner, opener = async () => true) {
  let output = "";
  const openBrowser = vi.fn(async (link: Secret<string>) => {
    expect(link.reveal() === origin + path).toBe(true);
    return opener();
  });
  const exit = await run(
    {
      argv: ["web", ...args],
      env: { POLITBURO_URL: origin, POLITBURO_OWNER_TOKEN: token },
      stdinIsTerminal: false,
      stdin: async () => new TextEncoder().encode("pbp1.synthetic"),
      stdout: (t) => {
        output += t;
      },
      stderr: (t) => {
        output += t;
      },
      print: async (t) => {
        output += t;
        return "written";
      },
      home: "/unused",
      cwd: "/unused",
      sleep: async () => {},
      now: Date.now,
      interrupt: new AbortController().signal,
      cli: "politburo",
      machine: thisMachine(),
      startDetached: () => "not_started",
      newCommandId: () => "unused",
      openBrowser,
    },
    "test",
  );
  for (const value of [owner, path, "pbp1.synthetic", "hostile"]) expect(output.includes(value)).toBe(false);
  return { exit, opened: openBrowser.mock.calls.length };
}

it.each([
  [owner, `Owner ${owner}`],
  ["", "Person pbp1.synthetic"],
] as const)("opens a one-use link without a workspace or a session", async (token, auth) => {
  const deadline = new AbortController().signal;
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline);
  const call = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(`${origin}/sign-in/link`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.signal === deadline).toBe(true);
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get("authorization") === auth).toBe(true);
    return Response.json({ path });
  });
  vi.stubGlobal("fetch", call);
  expect(await command([], token)).toEqual({ exit: 0, opened: 1 });
  expect(call).toHaveBeenCalledTimes(1);
  expect(timeout).toHaveBeenCalledWith(CALL_TIMEOUT_DEFAULT);
});

it("never follows a server-supplied destination or opens an echoed token", async () => {
  for (const bad of [
    origin + path,
    `//example.invalid${path}`,
    `${path}&extra=1`,
    `${path}#hostile`,
    `${path}\n`,
    "/sign-in?token=hostile",
  ]) {
    vi.stubGlobal("fetch", async () => Response.json({ path: bad }));
    expect(await command([])).toEqual({ exit: 4, opened: 0 });
  }
  vi.stubGlobal("fetch", async () => Response.json({ path }));
  expect(await command([], "a".repeat(32))).toEqual({ exit: 4, opened: 0 });
});

it("keeps failures private and distinguishes refusal from a failed launch", async () => {
  for (const status of [401, 403]) {
    vi.stubGlobal("fetch", async () => new Response("hostile", { status }));
    expect(await command([])).toEqual({ exit: 1, opened: 0 });
  }
  vi.stubGlobal("fetch", async () => {
    throw new Error(owner);
  });
  expect(await command([])).toEqual({ exit: 4, opened: 0 });
  vi.stubGlobal("fetch", async () => Response.json({ path }));
  expect(await command([], owner, async () => false)).toEqual({ exit: 4, opened: 1 });
  expect(
    await command([], owner, async () => {
      throw new Error(path);
    }),
  ).toEqual({ exit: 4, opened: 1 });
});

it("rejects positional secrets and non-origin URLs before calling", async () => {
  const call = vi.fn();
  vi.stubGlobal("fetch", call);
  for (const args of [
    [owner],
    ["--url", `${origin}/prefix`],
    ["--url", "http://example.invalid"],
    ["--url", `${origin}?hostile`],
  ]) {
    expect(await command(args)).toEqual({ exit: 2, opened: 0 });
  }
  expect(call).not.toHaveBeenCalled();
});

it("bounds the response and rejects extra fields and malformed JSON", async () => {
  for (const body of [JSON.stringify({ path, extra: true }), "hostile", JSON.stringify({ path }).padEnd(513)]) {
    vi.stubGlobal("fetch", async () => new Response(body));
    expect(await command([])).toEqual({ exit: 4, opened: 0 });
  }
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ path }).padEnd(512)));
  expect(await command([])).toEqual({ exit: 0, opened: 1 });
});
