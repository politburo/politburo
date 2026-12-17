import { describe, expect, it } from "vitest";
import { serverFrom, stateHome } from "./configuration.ts";

describe("the server a command calls", () => {
  const env = { POLITBURO_URL: "https://politburo.example.org", POLITBURO_WORKSPACE: "acme" };

  it("comes from the environment", () => {
    expect(serverFrom({ env, url: undefined, workspace: undefined })).toEqual({
      ok: true,
      value: { base: "https://politburo.example.org", workspace: "acme" },
    });
  });

  it("comes from the flags over the environment", () => {
    expect(serverFrom({ env, url: "http://127.0.0.1:8787", workspace: "other" })).toEqual({
      ok: true,
      value: { base: "http://127.0.0.1:8787", workspace: "other" },
    });
  });

  it("keeps a path and drops trailing slashes", () => {
    const server = serverFrom({ env, url: "https://example.org/politburo//", workspace: undefined });
    expect(server.ok && server.value.base).toBe("https://example.org/politburo");
  });

  it("is a usage error when either is missing or empty", () => {
    for (const given of [
      { env: {}, url: undefined, workspace: "acme" },
      { env: { POLITBURO_URL: "" }, url: undefined, workspace: "acme" },
      { env: { POLITBURO_URL: "https://example.org" }, url: undefined, workspace: undefined },
      { env: { POLITBURO_URL: "https://example.org", POLITBURO_WORKSPACE: "" }, url: undefined, workspace: "" },
    ]) {
      expect(serverFrom(given).ok).toBe(false);
    }
  });

  it("refuses a URL that is not http or https, or holds credentials, a query or a fragment, without repeating it", () => {
    for (const url of [
      "not a url",
      "ftp://example.org",
      "https://user:secret-password@example.org",
      "https://example.org/?key=secret-query",
      "https://example.org/#secret-fragment",
    ]) {
      const server = serverFrom({ env, url, workspace: undefined });
      expect(server.ok).toBe(false);
      expect(JSON.stringify(server)).not.toContain("secret");
    }
  });

  it("takes plain http: for each form of the loopback", () => {
    for (const [url, base] of [
      ["http://localhost:8787", "http://localhost:8787"],
      ["http://LOCALHOST", "http://localhost"],
      ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
      ["http://127.255.255.254", "http://127.255.255.254"],
      ["http://127.1", "http://127.0.0.1"],
      ["http://[::1]:8787", "http://[::1]:8787"],
      ["http://[0:0:0:0:0:0:0:1]", "http://[::1]"],
    ] as const) {
      expect(serverFrom({ env, url, workspace: undefined })).toEqual({ ok: true, value: { base, workspace: "acme" } });
    }
  });

  it("refuses plain http: for a host that is not the loopback, before any call", () => {
    for (const url of [
      "http://politburo.example.org",
      "http://126.255.255.255",
      "http://128.0.0.1",
      "http://localhost.example.org",
      "http://127.0.0.1.example.org",
      "http://[::2]",
      "http://[::ffff:127.0.0.1]",
      "http://0.0.0.0",
    ]) {
      const server = serverFrom({ env, url, workspace: undefined });
      expect(server).toEqual({ ok: false, error: { code: "usage", message: expect.stringContaining("https:") } });
    }
    expect(serverFrom({ env, url: "https://politburo.example.org", workspace: undefined }).ok).toBe(true);
  });

  it("refuses a workspace outside the id syntax", () => {
    for (const workspace of ["../acme", "-acme", "a".repeat(65), "ac me"]) {
      expect(serverFrom({ env, url: undefined, workspace }).ok).toBe(false);
    }
    expect(serverFrom({ env, url: undefined, workspace: "a".repeat(64) }).ok).toBe(true);
  });
});

describe("the state folder", () => {
  it("is POLITBURO_HOME, else .politburo in the user's home", () => {
    expect(stateHome({ env: { POLITBURO_HOME: "/var/state" }, home: "/home/ada" })).toBe("/var/state");
    expect(stateHome({ env: { POLITBURO_HOME: "" }, home: "/home/ada" })).toBe("/home/ada/.politburo");
    expect(stateHome({ env: {}, home: "/home/ada" })).toBe("/home/ada/.politburo");
  });
});
