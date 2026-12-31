import { sha256Hex } from "../sha256-hex/sha256-hex.ts";
import { unreachable } from "../unreachable/unreachable.ts";
import type { SendMessage } from "./message.ts";
import type { ReplyMessage } from "./reply.ts";

/**
 * The position keeps a send across handover, but addressing a particular
 * session binds its generation. Hash what was asked for, never the holders
 * a role resolved to or the new ids the handler allocated. Tuples fix the
 * order independently of JSON key order and escape even refused text.
 */
export function sendFingerprint(command: SendMessage | ReplyMessage): Promise<string> {
  const { topology, sender, to, kind, reference, body } = command;
  const owner = sender.kind === "person" ? ["person", sender.person] : ["position", sender.position];
  if ("source" in command) {
    const target = to.kind === "person" ? ["person"] : recipient(to);
    return sha256Hex(
      JSON.stringify(["reply", topology, owner, [target], kind, reference ?? null, body, command.source]),
    );
  }
  // Preserve the exact tuple for all existing unlimited outcomes.
  const tuple = ["send", topology, owner, [recipient(command.to)], kind, reference ?? null, body];
  return sha256Hex(JSON.stringify(command.collectWithin === undefined ? tuple : [...tuple, command.collectWithin]));
}

function recipient(to: SendMessage["to"]): readonly (string | number)[] {
  switch (to.kind) {
    case "group":
      return [to.kind, to.group];
    case "team":
      return [to.kind, to.team];
    case "selection":
      return [to.kind, ...to.sessions.flatMap(({ position, generation }) => [position, generation])];
    case "position":
      return [to.kind, to.position];
    case "session":
      return [to.kind, to.position, to.generation];
    case "people":
      return [to.kind];
    case "person_role":
      return [to.kind, to.role];
    default:
      return unreachable(to);
  }
}
