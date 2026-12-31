import {
  commandId,
  ok,
  PERSON_TOKEN_PREFIX,
  type Result,
  Secret,
  type TopologyName,
  topologyName,
} from "@politburo/core";
import type { Credential } from "../client/client.ts";
import { ENV, type Server, serverFrom, type UsageError, usage } from "../configuration/configuration.ts";
import { type PrintingIo, utf8Text } from "../io/io.ts";

// What every command a person runs starts with: the server from the flags or
// the environment, and the person's token, the deployment owner's or one the
// deployment gave a person (#420). A token that begins as a person token does
// is sent as `Authorization: Person <token>`, any other as `Owner <token>`,
// which is all a host from before person tokens takes. An owner token made by
// the host's README or the deploy command never begins so: one is hex and the
// other base64url, and neither alphabet has a full stop. One the owner chose
// may, and needs a host that takes person tokens. The token comes from
// the environment or standard input, never an argument, which other processes
// can read, and it is printed nowhere.

/** The server a person's command calls, and the credential its calls carry. */
export type Owner = { readonly server: Server; readonly credential: Credential };

// What a header's credential can hold: visible ASCII, no space. Anything
// else would make `fetch` refuse the header, which reads as a network failure.
const TOKEN = /^[\x21-\x7e]+$/;

/** What a person token begins with: its prefix and the full stop after it. */
const PERSON_TOKEN_START = `${PERSON_TOKEN_PREFIX}.`;

/**
 * The server, then the token from `POLITBURO_OWNER_TOKEN`, else
 * standard input, trimmed. Standard input that is a terminal is not read: a
 * person would have to end it by hand, and the token would show as typed.
 */
export async function openOwner(
  io: PrintingIo,
  given: { readonly url?: string | undefined; readonly workspace?: string | undefined },
): Promise<Result<Owner, UsageError>> {
  const server = serverFrom({ env: io.env, url: given.url, workspace: given.workspace });
  if (!server.ok) return server;
  const credential = await personCredential(io);
  return credential.ok ? ok({ server: server.value, credential: credential.value }) : credential;
}

export async function personCredential(
  io: PrintingIo,
): Promise<Result<Extract<Credential, { kind: "owner" | "person" }>, UsageError>> {
  const missing = `No token: set ${ENV.ownerToken} to the owner token or a person token, or give it on standard input.`;
  const set = io.env[ENV.ownerToken];
  if ((set === undefined || set === "") && io.stdinIsTerminal) return usage(missing);
  // Text that is not UTF-8 cannot be a token, and is read as none.
  const text = set === undefined || set === "" ? (utf8Text(await io.stdin()) ?? "") : set;
  const token = new Secret(text.trim());
  if (token.reveal() === "") return usage(missing);
  if (!TOKEN.test(token.reveal())) {
    return usage(
      "The owner token or person token holds a space or a character a header cannot carry: check what was given.",
    );
  }
  const kind = token.reveal().startsWith(PERSON_TOKEN_START) ? "person" : "owner";
  return ok({ kind, token });
}

/** The topology a command names, from `--topology`, else `POLITBURO_TOPOLOGY`. */
export function topologyFrom(io: PrintingIo, given: string | undefined): Result<TopologyName, UsageError> {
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
