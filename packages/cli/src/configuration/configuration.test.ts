import { SESSION_LINK_MAX_LENGTH } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { serverFrom, sessionLinkFrom, sessionLinkUnread, stateHome } from "./configuration.ts";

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

describe("the session's link", () => {
  const ID = "016TxJKszmWu6w2SgZNVSk2h";

  it("is POLITBURO_SESSION_LINK as it is set, over the cloud session's own", () => {
    const link = "https://example.test/sessions/one";
    expect(sessionLinkFrom({ POLITBURO_SESSION_LINK: link, CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${ID}` })).toBe(link);
  });

  it("is the web address a Claude Code cloud session's id gives, when none is set", () => {
    expect(sessionLinkFrom({ CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${ID}` })).toBe(
      `https://claude.ai/code/session_${ID}`,
    );
    expect(sessionLinkFrom({ POLITBURO_SESSION_LINK: "", CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${ID}` })).toBe(
      `https://claude.ai/code/session_${ID}`,
    );
  });

  it("is none for a set link that does not check, rather than the cloud session's, and never refuses", () => {
    for (const given of [
      "http://example.test/",
      "https://user@example.test/",
      "https://example.test/a b",
      `https://example.test/${"a".repeat(SESSION_LINK_MAX_LENGTH)}`,
      "not a link",
    ]) {
      expect(sessionLinkFrom({ POLITBURO_SESSION_LINK: given, CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${ID}` })).toBe(
        undefined,
      );
    }
  });

  it("is unread only when POLITBURO_SESSION_LINK is set to a value that does not check", () => {
    expect(sessionLinkUnread({ POLITBURO_SESSION_LINK: "http://example.test/" })).toBe(true);
    expect(sessionLinkUnread({ POLITBURO_SESSION_LINK: "https:example.test/" })).toBe(true);
    expect(sessionLinkUnread({ POLITBURO_SESSION_LINK: "https://example.test/session" })).toBe(false);
    expect(sessionLinkUnread({ POLITBURO_SESSION_LINK: "" })).toBe(false);
    expect(sessionLinkUnread({ CLAUDE_CODE_REMOTE_SESSION_ID: "not an id" })).toBe(false);
    expect(sessionLinkUnread({})).toBe(false);
  });

  it("is none with nothing set, and for a cloud session's id not of its shape", () => {
    expect(sessionLinkFrom({})).toBe(undefined);
    for (const id of [ID, `cse_`, `cse_${ID}/x`, `cse_${ID} `, `xcse_${ID}`, `cse_${"a".repeat(65)}`]) {
      expect(sessionLinkFrom({ CLAUDE_CODE_REMOTE_SESSION_ID: id })).toBe(undefined);
    }
    expect(sessionLinkFrom({ CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${"a".repeat(64)}` })).toBe(
      `https://claude.ai/code/session_${"a".repeat(64)}`,
    );
  });

  it("goes with the server built from the same environment, and is absent from one built without it", () => {
    const env = { POLITBURO_URL: "https://politburo.example.org", POLITBURO_WORKSPACE: "acme" };
    const linked = serverFrom({
      env: { ...env, CLAUDE_CODE_REMOTE_SESSION_ID: `cse_${ID}` },
      url: undefined,
      workspace: undefined,
    });
    expect(linked).toEqual({
      ok: true,
      value: { base: "https://politburo.example.org", workspace: "acme", link: `https://claude.ai/code/session_${ID}` },
    });
    const unlinked = serverFrom({ env, url: undefined, workspace: undefined });
    expect(unlinked.ok && Object.hasOwn(unlinked.value, "link")).toBe(false);
  });
});

describe("the state folder", () => {
  it("is POLITBURO_HOME, else .politburo in the user's home", () => {
    expect(stateHome({ env: { POLITBURO_HOME: "/var/state" }, home: "/home/ada" })).toBe("/var/state");
    expect(stateHome({ env: { POLITBURO_HOME: "" }, home: "/home/ada" })).toBe("/home/ada/.politburo");
    expect(stateHome({ env: {}, home: "/home/ada" })).toBe("/home/ada/.politburo");
  });
});
