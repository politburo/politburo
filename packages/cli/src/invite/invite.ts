import { ok, type Result, Secret, type TopologyName, topologyName } from "@politburo/core";
import { z } from "zod";
import { type Server, serverFrom, type UsageError, usage } from "../configuration/configuration.ts";

// The invite: one string that carries the server, the workspace, the
// topology and a credential to report in with, an enrolment code for one
// position or a role invite for any free position of a role, so a session
// joins with one paste. `pb1.<base64url of the server, workspace and
// topology>.<code>`, versioned by its prefix. It does not say which the
// credential is: only the server can tell, by checking it, and the CLI
// reports in with both alike. The whole of it is a secret, held in `Secret` from the
// moment it is read, and nothing the CLI prints holds any part of it: an
// error says what is wrong with an invite, never what it holds.

/** The prefix of an invite this CLI reads and writes. */
export const INVITE_VERSION = "pb1";

/**
 * The line that ends the heredoc an invite is given in, on `join -`'s
 * standard input. No invite can be this line: every invite begins with its
 * version's prefix and a dot.
 */
export const INVITE_DELIMITER = "INVITE";

/** What an invite carries: where to report in, and the code to report in with. */
export type Invite = {
  readonly server: Server;
  readonly topology: TopologyName;
  readonly code: Secret<string>;
};

const payload = z.strictObject({ server: z.string(), workspace: z.string(), topology: z.string() });

/** The invite's text for a server, a topology and a code, as `issue-code` prints it. */
export function inviteText(invite: Invite): Secret<string> {
  const named = JSON.stringify({
    server: invite.server.base,
    workspace: invite.server.workspace,
    topology: invite.topology,
  } satisfies z.infer<typeof payload>);
  return new Secret(`${INVITE_VERSION}.${Buffer.from(named, "utf8").toString("base64url")}.${invite.code.reveal()}`);
}

const NOT_AN_INVITE = "That is not an invite, or not the whole of one: copy it again from the prompt it came in.";

// The base64url alphabet, without padding, which is how the invite is written.
const BASE64URL = /^[A-Za-z0-9_-]+$/;
// Another invite's prefix, from a CLI that writes a later version.
const PREFIX = /^pb[0-9]+$/;
// What a code can hold: visible ASCII, no space, as a header carries it.
const CODE = /^[\x21-\x7e]+$/;

/**
 * Reads an invite. Each value has one text: the payload must be what
 * {@link inviteText} writes for what it decodes to, so two texts never name
 * one invite. The server is held to the rules a configured one is, so an
 * invite cannot send a code where `POLITBURO_URL` could not.
 */
export function parseInvite(given: Secret<string>): Result<Invite, UsageError> {
  const text = given.reveal().trim();
  const first = text.indexOf(".");
  const second = text.indexOf(".", first + 1);
  if (first < 0 || second < 0) return usage(NOT_AN_INVITE);
  const prefix = text.slice(0, first);
  const encoded = text.slice(first + 1, second);
  const code = new Secret(text.slice(second + 1));
  if (prefix !== INVITE_VERSION) {
    return PREFIX.test(prefix)
      ? usage(
          `That invite is of another version than this CLI reads (${INVITE_VERSION}): run it with the CLI the prompt names.`,
        )
      : usage(NOT_AN_INVITE);
  }
  if (!BASE64URL.test(encoded) || !CODE.test(code.reveal())) return usage(NOT_AN_INVITE);
  const named = decoded(Buffer.from(encoded, "base64url"));
  if (named === undefined) return usage(NOT_AN_INVITE);
  const server = serverFrom({ env: {}, url: named.server, workspace: named.workspace });
  // The rules a configured server is held to, so an invite sends a code nowhere POLITBURO_URL could not.
  if (!server.ok) {
    return usage(
      "That invite names a server or workspace this CLI does not call (an https: URL, or http: on the loopback only, with no user name, password, query or fragment): ask a topology owner for a new invite.",
    );
  }
  const topology = topologyName(named.topology);
  if (!topology.ok) {
    return usage("That invite names a topology that is not a topology's name: ask a topology owner for a new invite.");
  }
  const invite = { server: server.value, topology: topology.value, code };
  // Base64 that decodes leniently, JSON with other spacing or key order, a
  // server as the configuration would not write it: the same invite in another text.
  return inviteText(invite).reveal() === text ? ok(invite) : usage(NOT_AN_INVITE);
}

// What the payload names, or nothing for bytes that are not UTF-8 JSON of its shape.
function decoded(bytes: Uint8Array): z.infer<typeof payload> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return undefined;
  }
  const parsed = payload.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
