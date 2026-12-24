import { describe, expect, it } from "vitest";
import { SESSION_LINK_HEADER, SESSION_LINK_MAX_LENGTH, sessionLink, sessionLinkOf } from "./session-link.ts";

// A session's web address: what the check takes as a link, and what a
// request's header gives.

const LINK = "https://example.test/code/session_abc";

/** A link of exactly `length` characters. */
function linkOf(length: number): string {
  return `https://example.test/${"a".repeat(length - "https://example.test/".length)}`;
}

describe("a session's link", () => {
  it("is an https URL, kept as it was given", () => {
    const link = sessionLink(LINK);

    expect(link).toEqual({ ok: true, value: LINK });
  });

  it("is kept as given, not as the URL parser would write it", () => {
    expect(sessionLink("https://EXAMPLE.test")).toEqual({ ok: true, value: "https://EXAMPLE.test" });
  });

  it("takes the bound, 2048 characters, and refuses one past it", () => {
    expect(SESSION_LINK_MAX_LENGTH).toBe(2048);
    expect(sessionLink(linkOf(2048))).toEqual({ ok: true, value: linkOf(2048) });
    expect(sessionLink(linkOf(2049))).toEqual({ ok: false, error: { code: "session_link_too_long" } });
  });

  it.each([
    ["plain HTTP", "http://example.test/session"],
    ["a script", "javascript:alert(1)"],
    ["a file", "file:///etc/passwd"],
    ["a user name", "https://ada@example.test/session"],
    ["a password", "https://ada:secret@example.test/session"],
    ["an empty password", "https://:secret@example.test/session"],
    ["no URL", "session_abc"],
    ["no slashes after the scheme", "https:evil.example/x"],
    ["one slash after the scheme", "https:/evil.example/x"],
    ["three slashes after the scheme", "https:///evil.example/x"],
    ["the scheme in capitals", "HTTPS://example.test/session"],
    ["backslashes for slashes", "https:\\\\evil.example\\x"],
    ["a backslash after the scheme's slashes", "https://\\evil.example/x"],
    ["a backslash before a user name's at sign", "https://claude.ai\\@evil.example/"],
    ["a backslash in the path", "https://example.test/a\\b"],
  ])("refuses %s", (_name, text) => {
    expect(sessionLink(text)).toEqual({ ok: false, error: { code: "session_link_not_https" } });
  });

  it.each([
    ["empty", ""],
    ["a space", "https://example.test/a b"],
    ["a tab", "https://example.test/a\tb"],
    ["an escape", "https://example.test/\u001b[31m"],
    ["DEL", "https://example.test/\u007f"],
    ["U+009B", "https://example.test/\u009b"],
    ["a letter past ASCII", "https://exämple.test/"],
    ["a newline", "https://example.test/\n"],
  ])("refuses text that is not visible ASCII: %s", (_name, text) => {
    expect(sessionLink(text)).toEqual({ ok: false, error: { code: "session_link_not_visible_ascii" } });
  });
});

describe("a request's link", () => {
  function request(headers: Record<string, string>): Request {
    return new Request("https://politburo.test/w/w/v1/heartbeat", { method: "POST", headers });
  }

  it("is the header's value when it checks", () => {
    expect(SESSION_LINK_HEADER).toBe("politburo-session-link");
    expect(sessionLinkOf(request({ [SESSION_LINK_HEADER]: LINK }))).toBe(LINK);
  });

  it("is absent with no header, and for one that does not check, which is passed over, never refused", () => {
    expect(sessionLinkOf(request({}))).toBeUndefined();
    expect(sessionLinkOf(request({ [SESSION_LINK_HEADER]: "http://example.test/" }))).toBeUndefined();
    expect(sessionLinkOf(request({ [SESSION_LINK_HEADER]: linkOf(2049) }))).toBeUndefined();
  });
});
