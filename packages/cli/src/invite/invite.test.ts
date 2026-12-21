import { Secret, topologyName } from "@politburo/core";
import { describe, expect, it } from "vitest";
import { workspaceId } from "../configuration/configuration.ts";
import { INVITE_VERSION, type Invite, type InviteKind, inviteText, parseInvite } from "./invite.ts";

// The invite's text and its reading: one text for each invite, and every
// refusal a usage error that holds no part of what it was given.

const CODE = "code-1.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function invite(
  server = "https://politburo.example.org",
  workspace = "acme",
  topology = "build",
  kind: InviteKind = "enrolment_code",
): Invite {
  const id = workspaceId(workspace);
  const name = topologyName(topology);
  if (!id.ok || !name.ok) throw new Error("A test's names are valid");
  return { server: { base: server, workspace: id.value }, topology: name.value, kind, code: new Secret(CODE) };
}

const encoded = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/** Reads the text, expecting a refusal, and gives its message once it is shown to hold none of the text. */
function refused(text: string): string {
  const read = parseInvite(new Secret(text));
  if (read.ok) throw new Error("Expected a refusal");
  expect(read.error.code).toBe("usage");
  for (const part of [text, ...text.split("."), CODE, CODE.slice(CODE.indexOf(".") + 1, CODE.indexOf(".") + 17)]) {
    if (part.length >= 4) expect(read.error.message).not.toContain(part);
  }
  return read.error.message;
}

describe("the invite", () => {
  it("is pb1, the server, workspace and topology as base64url JSON, and the code, and reads back as itself", () => {
    const text = inviteText(invite()).reveal();

    expect(INVITE_VERSION).toBe("pb1");
    expect(text).toBe(
      `pb1.${encoded({ server: "https://politburo.example.org", workspace: "acme", topology: "build" })}.${CODE}`,
    );
    const read = parseInvite(new Secret(text));
    expect(read.ok && { ...read.value, code: read.value.code.reveal() }).toEqual({ ...invite(), code: CODE });
    expect(read.ok && read.value.code).toBeInstanceOf(Secret);
  });

  it("names a role invite's kind in its payload, and an enrolment code's not at all, and reads each back", () => {
    const role = invite("https://politburo.example.org", "acme", "build", "role_invite");
    const text = inviteText(role).reveal();

    expect(text).toBe(
      `pb1.${encoded({ server: "https://politburo.example.org", workspace: "acme", topology: "build", credential: "role_invite" })}.${CODE}`,
    );
    const read = parseInvite(new Secret(text));
    expect(read.ok && read.value.kind).toBe("role_invite");
    const code = parseInvite(inviteText(invite()));
    expect(code.ok && code.value.kind).toBe("enrolment_code");
  });

  it("is refused for a kind it does not know, or a kind named for an enrolment code", () => {
    const named = { server: "https://politburo.example.org", workspace: "acme", topology: "build" };
    for (const credential of ["enrolment_code", "role", null, 1]) {
      expect(refused(`pb1.${encoded({ ...named, credential })}.${CODE}`)).toContain("That is not an invite");
    }
  });

  it("reads with the whitespace a paste brings around it, and a server behind a path", () => {
    const behind = inviteText(invite("https://politburo.example.org/control")).reveal();

    const read = parseInvite(new Secret(`  ${behind}\n`));

    expect(read.ok && read.value.server.base).toBe("https://politburo.example.org/control");
  });

  it("reads a loopback server over plain HTTP, as the configuration does", () => {
    const read = parseInvite(inviteText(invite("http://127.0.0.1:8787")));

    expect(read.ok && read.value.server.base).toBe("http://127.0.0.1:8787");
  });

  it("prints as redacted", () => {
    expect(String(inviteText(invite()))).not.toContain(CODE);
    expect(JSON.stringify({ invite: inviteText(invite()) })).not.toContain(CODE);
  });

  it("is refused, saying it is none or only part of one, for text that is not an invite", () => {
    const payload = encoded({ server: "https://politburo.example.org", workspace: "acme", topology: "build" });
    const cases = [
      "",
      CODE,
      "pb1",
      `pb1.${payload}`,
      `pb1.${payload}.`,
      `pb1..${CODE}`,
      `PB1.${payload}.${CODE}`,
      `pb1.${payload}=.${CODE}`,
      `pb1.${payload}+.${CODE}`,
      `pb1.${payload}.${CODE} more`,
      `pb1.${payload}.${CODE}\u00e9`,
      `pb1.${encoded("not an object")}.${CODE}`,
      `pb1.${encoded({ server: "https://politburo.example.org", workspace: "acme" })}.${CODE}`,
      `pb1.${encoded({ server: "https://politburo.example.org", workspace: "acme", topology: "build", more: 1 })}.${CODE}`,
      `pb1.${Buffer.from("{not json", "utf8").toString("base64url")}.${CODE}`,
      `pb1.${Buffer.from([0xff, 0xfe, 0x7b]).toString("base64url")}.${CODE}`,
    ];
    for (const text of cases) {
      expect(refused(text)).toBe(
        "That is not an invite, or not the whole of one: copy it again from the prompt it came in.",
      );
    }
  });

  it("is refused for a text that is not the one inviteText writes for what it holds, so one invite has one text", () => {
    // The same values, written another way: keys in another order, spaces, a trailing slash, a byte order mark.
    const others = [
      { topology: "build", workspace: "acme", server: "https://politburo.example.org" },
      { server: "https://politburo.example.org/", workspace: "acme", topology: "build" },
      { server: "HTTPS://politburo.example.org", workspace: "acme", topology: "build" },
    ].map((value) => `pb1.${encoded(value)}.${CODE}`);
    const spaced = Buffer.from(
      JSON.stringify({ server: "https://politburo.example.org", workspace: "acme", topology: "build" }, null, 1),
    );
    const marked = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        JSON.stringify({ server: "https://politburo.example.org", workspace: "acme", topology: "build" }),
        "utf8",
      ),
    ]);
    for (const text of [
      ...others,
      `pb1.${spaced.toString("base64url")}.${CODE}`,
      `pb1.${marked.toString("base64url")}.${CODE}`,
    ]) {
      expect(refused(text)).toContain("That is not an invite");
    }
  });

  it("is refused, naming the version it reads, for an invite of another version", () => {
    const text = inviteText(invite())
      .reveal()
      .replace(/^pb1\./, "pb2.");

    expect(refused(text)).toBe(
      "That invite is of another version than this CLI reads (pb1): run it with the CLI the prompt names.",
    );
    expect(refused(text.replace(/^pb2\./, "pb10."))).toContain("another version");
  });

  it("is refused for a server this CLI does not call, or a workspace or topology that is not a name", () => {
    const cases = [
      { server: "http://politburo.example.org", workspace: "acme", topology: "build" },
      { server: "https://user:secret@politburo.example.org", workspace: "acme", topology: "build" },
      { server: "https://politburo.example.org?code=1", workspace: "acme", topology: "build" },
      { server: "ftp://politburo.example.org", workspace: "acme", topology: "build" },
      { server: "not a url", workspace: "acme", topology: "build" },
      { server: "", workspace: "acme", topology: "build" },
      { server: "https://politburo.example.org", workspace: "", topology: "build" },
      { server: "https://politburo.example.org", workspace: "a/b", topology: "build" },
    ];
    for (const value of cases) {
      expect(refused(`pb1.${encoded(value)}.${CODE}`)).toBe(
        "That invite names a server or workspace this CLI does not call (an https: URL, or http: on the loopback only, with no user name, password, query or fragment): ask its owner for a new invite.",
      );
    }
    expect(
      refused(`pb1.${encoded({ server: "https://politburo.example.org", workspace: "acme", topology: "" })}.${CODE}`),
    ).toBe("That invite names a topology that is not a topology's name: ask its owner for a new invite.");
  });
});
