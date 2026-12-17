import { commandId, ok, type Result, Secret, type TopologyName, topologyName } from "@politburo/core";
import type { Credential } from "../client/client.ts";
import { ENV, type Server, serverFrom, type UsageError, usage } from "../configuration/configuration.ts";
import { type Io, utf8Text } from "../io/io.ts";

// What every command a person runs starts with: the server from the flags or
// the environment, and the owner token, which the deployed host takes as
// `Authorization: Owner <token>`. The token comes from the environment or
// standard input, never an argument, which other processes can read, and it
// is printed nowhere.

/**
 * The options of every command a person runs: the server's, as
 * `SERVER_OPTIONS` has them (written out, since a spread cannot be typed
 * under `isolatedDeclarations`).
 */
export const PERSON_OPTIONS = {
  url: { type: "string" },
  workspace: { type: "string" },
  json: { type: "boolean" },
} as const;

/** The server a person's command calls, and the credential its calls carry. */
export type Owner = { readonly server: Server; readonly credential: Credential };

// What a header's credential can hold: visible ASCII, no space. Anything
// else would make `fetch` refuse the header, which reads as a network failure.
const TOKEN = /^[\x21-\x7e]+$/;

/**
 * The server, then the owner token from `POLITBURO_OWNER_TOKEN`, else
 * standard input, trimmed. Standard input that is a terminal is not read: a
 * person would have to end it by hand, and the token would show as typed.
 */
export async function openOwner(
  io: Io,
  given: { readonly url?: string | undefined; readonly workspace?: string | undefined },
): Promise<Result<Owner, UsageError>> {
  const server = serverFrom({ env: io.env, url: given.url, workspace: given.workspace });
  if (!server.ok) return server;
  const missing = `No owner token: set ${ENV.ownerToken} or give the token on standard input.`;
  const set = io.env[ENV.ownerToken];
  if ((set === undefined || set === "") && io.stdinIsTerminal) return usage(missing);
  // Text that is not UTF-8 cannot be a token, and is read as none.
  const text = set === undefined || set === "" ? (utf8Text(await io.stdin()) ?? "") : set;
  const token = new Secret(text.trim());
  if (token.reveal() === "") return usage(missing);
  if (!TOKEN.test(token.reveal())) {
    return usage("The owner token holds a space or a character a header cannot carry: check what was given.");
  }
  return ok({ server: server.value, credential: { kind: "owner", token } });
}

/** The topology a command names, from `--topology`, else `POLITBURO_TOPOLOGY`. */
export function topologyFrom(io: Io, given: string | undefined): Result<TopologyName, UsageError> {
  const text = given ?? io.env[ENV.topology];
  if (text === undefined || text === "") return usage(`No topology: set ${ENV.topology} or pass --topology.`);
  const name = topologyName(text);
  // The text is not repeated: it was given as an argument.
  return name.ok ? name : usage("A topology's name is 1 to 64 ASCII letters, digits, '_' and '-'.");
}

/** The command id `--command-id` names, when it is given. */
export function givenCommandId(given: string | undefined): Result<string | undefined, UsageError> {
  if (given === undefined) return ok(undefined);
  const id = commandId(given);
  return id.ok ? ok(id.value) : usage("--command-id takes an id: 1 to 64 ASCII letters, digits, '_' and '-'.");
}
