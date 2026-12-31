import { spawn } from "node:child_process";
import { Secret } from "@politburo/core";
import { expect, it, vi } from "vitest";
import { openBrowser } from "./open-browser.ts";

vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn: vi.fn(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    }),
  };
});

const url = "https://example.invalid/sign-in?token=synthetic";
it.each([
  ["linux", "xdg-open", [url]],
  ["darwin", "/usr/bin/open", [url]],
  ["win32", "rundll32.exe", ["url.dll,FileProtocolHandler", url]],
] as const)("passes one URL through the %s desktop launcher", async (platform, program, args) => {
  const actual = Object.getOwnPropertyDescriptor(process, "platform");
  if (!actual) throw new Error("Missing platform");
  vi.clearAllMocks();
  try {
    Object.defineProperty(process, "platform", { value: platform });
    vi.stubEnv("POLITBURO_OWNER_TOKEN", "synthetic-credential");
    vi.stubEnv("BROWSER", "unused");
    expect(await openBrowser(new Secret(url))).toBe(true);
    const calls = vi.mocked(spawn).mock.calls;
    expect(calls.length).toBe(1);
    const call = calls[0];
    if (!call) throw new Error("Expected a launcher");
    expect(call[0]).toBe(program);
    expect(call[1]).toEqual(args);
    const options = call[2];
    expect(options?.stdio).toBe("ignore");
    expect(options?.shell).toBe(false);
    expect(options?.windowsHide).toBe(true);
    const names = [
      "PATH",
      "HOME",
      "USER",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XAUTHORITY",
      "XDG_RUNTIME_DIR",
      "XDG_CURRENT_DESKTOP",
      "XDG_CONFIG_HOME",
      "DBUS_SESSION_BUS_ADDRESS",
      "SystemRoot",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "TEMP",
      "TMP",
    ];
    const env = options?.env;
    expect(Object.keys(env ?? {}).sort()).toEqual(names.sort());
    expect(names.every((name) => env?.[name] === process.env[name])).toBe(true);
  } finally {
    Object.defineProperty(process, "platform", actual);
    vi.unstubAllEnvs();
  }
});
