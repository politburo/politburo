import {
  type BoundaryRefusal,
  LIMIT_NAMES,
  type OperationName,
  type Operations,
  ROLE_BINDINGS_MAX,
} from "@politburo/core";
import { age, when } from "../time-text/time-text.ts";

// What a person or an agent is told after a refusal: one plain sentence per
// code, saying what to do. The table is typed over every code the routes a
// session's commands and a person's commands call can give, as the core's
// table of operations declares them, so a code the core adds to one of those
// routes and this table lacks fails to compile. A code the table has no
// sentence for, such as one from a newer server, is printed alone.

/** The limits a topology may set, as a sentence names them: "a, b and c". */
const LIMIT_TEXT = `${LIMIT_NAMES.slice(0, -1).join(", ")} and ${LIMIT_NAMES.at(-1) ?? ""}`;

/** The routes a session's commands call. */
type SessionOperation =
  | "report_in"
  | "send"
  | "receive"
  | "fetch"
  | "fetch_return"
  | "list_returns"
  | "list_sent"
  | "list_unacked"
  | "ack_receipt"
  | "ack_processing"
  | "issue_mailbox_token"
  | "heartbeat"
  | "list_positions"
  | "fetch_charter"
  | "hand_over";

/** The routes a person's mail commands call, with the owner token: a session's mail routes, but the mailbox token's. */
type PersonMailOperation = "send" | "receive" | "fetch" | "fetch_return" | "ack_receipt" | "ack_processing";

/** The routes a person's commands call, with the owner token. */
type PersonOperation =
  | "apply_topology"
  | "export_topology"
  | "plan_topology"
  | "issue_enrolment_code"
  | "issue_role_invite"
  | "bind_role"
  | "unbind_role"
  | "list_positions"
  | "end_drain"
  | "end_session"
  | "close_workspace"
  | "open_workspace"
  | "workspace_positions"
  | "issue_standing_invite"
  | "list_standing_invites"
  | "revoke_standing_invite"
  | PersonMailOperation;

/** Every refusal one of the named routes can give, its caller rule's and the route's own included. */
type RefusalOf<Name extends OperationName> = {
  readonly [Each in Name]: Awaited<ReturnType<Operations[Each]["serve"]>> extends infer R
    ? R extends { readonly ok: false; readonly error: infer E }
      ? E
      : never
    : never;
}[Name];

/** Every code the CLI's commands can be answered with, the boundary's own before any route included. */
export type RefusalCode = Exclude<
  RefusalOf<SessionOperation | PersonOperation>["code"] | BoundaryRefusal["code"],
  PassingRefusalCode
>;

/**
 * A code the boundary answers 503, as a refusal that passes: the client reads
 * every answer of 500 or more as a fault and asks again (`client/client.ts`),
 * which words it as passing, so no table here holds a sentence for it.
 */
type PassingRefusalCode = "topology_start_unknown" | "limit_raise_unknown";

/**
 * How a session reports in again, given the command that joins and the one
 * that enrols. The state kept says neither how the session reported in nor
 * with what, and a refusal has no state at hand, so the advice names both: a
 * session that joined with an invite has no code to enrol with (22 Dec 2026,
 * #230).
 */
export function reportInAgain(commands: { readonly join: string; readonly enrol: string }): string {
  return `run ${commands.join} again with the invite this session joined with, or ${commands.enrol} again with the code it enrolled with, whichever way it reported in`;
}

/**
 * `reportInAgain` for a sentence the agent or a person reads, naming the CLI
 * as `politburo`. A table of sentences is written with it, and the line that
 * prints one gives it in the form this CLI was run, through `inCommandForm`.
 */
export const REPORT_IN_AGAIN: string = reportInAgain({ join: "politburo join", enrol: "politburo enrol" });

/** `reportInAgain` naming the CLI as `cli`, the form a command was run, for a line no table holds. */
export function reportInAgainAs(cli: string): string {
  return reportInAgain({ join: `${cli} join`, enrol: `${cli} enrol` });
}

/**
 * `text`, a sentence of this CLI's own, with each command it names as
 * `politburo <command>` named instead as `cli`, the form this CLI was run
 * (`Io.cli`), so advice a session reads gives a command its shell can run:
 * one that ran through npx has no `politburo` on its PATH (#373). Every table
 * of sentences is written with bare `politburo`, which the CLI's own name
 * never is elsewhere in them, as a test of every table shows; text another
 * party wrote, such as a message's body, never goes through it. Only a bare
 * word is a command: one that ends a path, such as an installed form
 * `./node_modules/.bin/politburo`, follows a `/` and is left as it is, so
 * text given in this form already comes out unchanged. A path can still hold
 * the word bare, after a space, so only text with no path in it goes through
 * here: a line that names a file, such as a usage error, names its commands
 * in `cli` as it is written. The form itself is left
 * as it is wherever the text holds it already, as a charter's advice does,
 * since a path in it, such as `node '/srv/my politburo checkout/main.ts'`,
 * may hold the word bare.
 */
export function inCommandForm(text: string, cli: string): string {
  if (cli === "politburo") return text;
  return text
    .split(cli)
    .map((piece) => piece.replaceAll(/(?<=^|[\s`'"(])politburo (?=[a-z])/g, () => `${cli} `))
    .join(cli);
}

/** One sentence for each code, without its code, ending with a full stop. */
export const REFUSAL_SENTENCES: Readonly<Record<RefusalCode, string>> = {
  route_unknown:
    "The server has no such route: check the workspace's name, that something is applied there and that you hold a role there, since a server answers so for a workspace it does not show you, then that POLITBURO_URL is the server's base URL, without /w/<workspace>, and that the server runs a version of Politburo with this command.",
  method_not_allowed: "The server refused the call's method, which this CLI does not choose: report it as a bug.",
  request_content_type_unsupported:
    "The server refused the call's content type, which this CLI does not choose: report it as a bug.",
  request_body_too_large: "The call is larger than the server takes: send a shorter body.",
  request_body_too_deep: "The call nests deeper than the server takes, which this CLI does not do: report it as a bug.",
  request_body_not_json: "The server did not read the call as JSON, which this CLI always sends: report it as a bug.",
  standing_invite_in_text:
    "Remove the standing invite from the field shown. For politburo-session-link, correct POLITBURO_SESSION_LINK or set it to none to send no address.",
  request_invalid:
    "The server did not take a value in the call, at the path shown: check the ids and options given, or update the CLI to the server's version.",
  caller_unidentified: `The server did not know who is calling: to get a session token, a session must ${REPORT_IN_AGAIN}; a person checks the token given in POLITBURO_OWNER_TOKEN or on standard input, and that a person token goes to a server of a version that takes them, since an older one takes only the owner token. A person whose person token is still refused asks the server's owner whether it still holds.`,
  caller_not_allowed:
    "The server does not take this kind of caller on this route: check that it runs the version of Politburo this CLI was made for, or report it as a bug.",
  session_token_invalid: `The server did not take the session token: check POLITBURO_URL and the workspace are the ones the session reported in at, or ${REPORT_IN_AGAIN}.`,
  session_replaced: "A later session has reported in for this position, so this one must stop working as it.",
  session_position_retired:
    "This session's position is retired, by an apply that no longer holds it or by the end of its drain, so this session must stop working as it.",
  mailbox_token_invalid: "The mailbox token has expired or does not check: get a new one with the session token.",
  enrolment_code_invalid:
    "The code or invite is not one this workspace issued: check the server, the workspace and the invite, which must be copied whole.",
  enrolment_code_used: "A code is used once: ask an owner or admin of the topology for a new one.",
  enrolment_code_position_retired:
    "An apply or the end of its drain has retired the code's position since the code was issued, so no session can report in as it: ask an owner or admin of the topology which position to take now.",
  enrolment_code_expired: "The code has expired: ask an owner or admin of the topology for a new one.",
  message_sender_unknown: `The server does not know this session's position in its topology: ${REPORT_IN_AGAIN}, or ask an owner of the topology.`,
  message_sender_not_current:
    "A later session has reported in for this position, so this one must stop working as it; the message was not sent.",
  charter_session_not_current:
    "A later session has reported in for this position, so this one must stop working as it; no charter was handed over.",
  hand_over_session_not_current:
    "A later session has reported in for this position, so this one must stop working as it; nothing was handed over, which is that session's to do.",
  position_not_in_group:
    "Use politburo end-session only for an active group position listed by politburo positions --as-person.",
  position_not_draining:
    "That position is not draining, so there is no drain to hand over or end: a session carries on working as it, and a topology owner or admin finds the positions that drain with politburo positions --as-person.",
  drain_end_not_owner:
    "Only an owner or admin of the topology may end a group session or a drain. Check --topology or POLITBURO_TOPOLOGY and the owner token or person token, or ask an owner or admin of the topology to end it.",
  message_sender_earlier_session:
    "An earlier session of this position used the same command id, and the message was not sent: run the command again, which sends it under a new id.",
  message_recipient_unknown:
    "No position or person with that name is in this topology: check the position id, or that the topology has an owner.",
  message_recipient_retired:
    "An apply, a drain ending or a group session ending has retired that position, so nothing is delivered to it again: run politburo positions to find whom to send to now.",
  message_recipient_session_not_current:
    "The session the message named no longer holds that position, or never did, and nothing was sent: to reach whoever holds it now, send to the position.",
  position_draining:
    "A position the call names is draining, since an apply no longer holds it: this session's own, or the recipient of a send. A draining position's session may only receive, read and ack its mail, send its heartbeat, fetch its charter, run `politburo positions`, inform the positions `politburo positions` lists for it, with `politburo send --to <position> --kind inform`, and owners and admins with `politburo send --to-people` (older servers: `politburo send --to-owners`), who stay open when `politburo positions` lists no one, and run `politburo hand-over` once it has handed over, which retires the position. Only the positions that may direct a draining position, and owners and admins, may send to it. Nothing was done, and no message was sent.",
  send_not_authorised:
    "The topology does not let this position send that kind of message to that recipient: check its charter, which enrol or join printed and `politburo charter` prints again. A message to owners or admins is always an inform. To another position, a directive needs a `may direct` mark in what `politburo positions` prints, and an inform needs that position's role and team in the charter's \"Whom you may message\" line; nothing goes to a position `politburo positions` does not list.",
  message_selection_invalid: "Choose one to 30 distinct positions and leave out your own session.",
  message_selection_stale: "Refresh the list of sessions and confirm your selection again.",
  message_too_many_recipients: "Choose fewer recipients. Waiting alone cannot make this send fit.",
  send_request_changed:
    "This id was used for a different send. Check the original result before sending again with a new id.",
  message_body_empty: "The body is empty: give the message's text, at least one character.",
  message_body_too_large:
    "The body is longer than 64 KiB of UTF-8: send a shorter one, or put the rest where a reference can point.",
  message_body_invalid: "The body is not well-formed text: send text that is UTF-8 throughout.",
  message_reference_invalid:
    "The reference is not a URI the server takes: give an ASCII URI with a scheme, such as https://example.org/pulls/7, of at most 2,048 characters.",
  send_limit_reached:
    "This position has reached a limit on sending, which `limit` names with its `bound`. For sender_per_minute, which counts what this position sends to every position in the clock's minute, and is named before any other limit reached, stop: a loop may be running, so send nothing to any position before `nextAt`, which is no promise either, since a limit of that recipient's pair or mail not taken may still refuse the same send then, check why so much went out, and tell owners and admins with politburo send --to-people --kind inform, which it never counts. For mail_not_taken, pair_per_hour and pair_per_day, stop sending to that recipient, and say so to whoever directs you; when that is the recipient, say so to owners and admins with politburo send --to-people --kind inform, and when a role is at its bound, wait until `nextAt` before writing to it. For --to-people, recipient.role names the role at its limit. Reach the other with --to-admins or --to-owners. On older servers use --to-owners. pair_per_day counts the messages both ways between this position and a position, but only this position's own to each role, since a person's sends are never counted. For sender_per_hour and sender_per_day, which count what this position sends to every position, stop sending to positions, and tell owners and admins with politburo send --to-people --kind inform, which those two never count. Mail to people is outside only those limits on what it sends to every position: pair_per_hour and pair_per_day still count its sends to each role, and can refuse that message too. For mail_not_taken, the recipient has not acked receipt of `bound` of this position's messages, 50 unless the topology sets its own, which no time frees: politburo sent --not-acked lists those this session sent, but not those an earlier session of the position sent. For a rate, `nextAt` is the earliest time, in milliseconds since the epoch, at which the send might pass, which is no promise, and the line above gives it as a time and how long until it. When `directivePasses` is true, the message would pass as a directive: send it with --kind direct only if it is one. A later try is a new send, under a new command id.",
  mailbox_unknown: `The server does not know this session's mailbox in its topology: ${REPORT_IN_AGAIN}, or ask an owner of the topology.`,
  mailbox_session_not_current:
    "A later session has reported in for this position, so this one must stop working as it.",
  receive_cursor_invalid:
    "The cursor is not one the server takes: run politburo inbox with --all to read from the start.",
  delivery_collection_expired:
    "The collection deadline passed. Do not act on this message. Ask the sender for a new delivery.",
  delivery_unknown:
    "No delivery with that id is in this session's mailbox: check the id, which politburo inbox prints first on each line. Read a delivery handed to this session with politburo read, and one returned to it, which politburo inbox marks returned, with politburo fetch-return.",
  delivery_not_handed_over:
    "The delivery has not been handed over yet: read it, or list it with politburo inbox, before acking receipt.",
  delivery_receipt_already_acked:
    "This session has already acked receipt of the delivery: nothing more is needed for receipt.",
  delivery_receipt_not_acked:
    "This session has not acked receipt of the delivery: run politburo ack with the delivery id first, then run it again with --done to ack it as done.",
  delivery_processing_already_acked:
    "The delivery has already been acked as done, which ends it: nothing more is needed.",
  topology_invalid: `The topology file has faults, each listed with its code and path: put them right and run the command again, which for apply is a new command once the file changes. Listed with codes and no paths, this is a stored answer to an earlier run under the same command id, one that sent another file or that a server from before an upgrade judged: run politburo plan on the file to see its faults now, and if it finds none, or refuses a topology never applied, run politburo apply again with --fresh. A key_unknown at a path ending in up_to on an entry in a team may mean an older server cannot apply groups. Put up_to on the team entry, never under roles. After a server upgrade, retry a refused apply with politburo apply --fresh. Where an issue is key_unknown at a path that ends at limits, the file's own, or key_missing at a team's limits and role, which an older server asks of a position, the server may be older than the file and take no send limits: take the limits out of the file, or once the server is upgraded run politburo apply again with --fresh. A key_unknown at a path below limits, with no key_missing at that limits and role, names a limit the server does not take: check its spelling, which is one of ${LIMIT_TEXT}. Where an issue is key_reserved, it names a position called limits, a word a team now keeps for its own send limits as it keeps teams and quota: give the position another name.`,
  topology_not_owner:
    "You may not apply this topology: once it exists only an owner or admin may, and in a workspace where you may not start a topology, as one another person made, a name never used is refused the same way. Ask an owner of the topology, if there is one, to bind you with politburo bind-role, then run politburo apply again with --fresh, or use a workspace where you may start one.",
  topology_name_taken:
    "You may not apply a topology of this name in this workspace: either it is taken and you are not one of its owners, or you may not start a topology in this workspace. Use a workspace of your own, or ask an owner of the topology, if there is one, to bind you with politburo bind-role, then run politburo apply again with --fresh.",
  topology_version_conflict:
    "The topology is at another version than --base-version names, shown as current: pass the version shown as --base-version. Shown as current 0, the topology had not been applied when that answer was made, and a first apply needs no plan: pass --base-version 0. If you ran this same command before, with the same file, --base-version and --plan-hash if you gave one, and gave no --fresh this time, this is that first run's answer and the version may have moved: run politburo plan on the file to see the version now, which stores nothing, and pass that one; plan refuses a topology never applied, whose version now is 0, and a caller who is not one of its owners. apply --fresh tries the apply again on purpose, and passes this check if the version now is the one --base-version names; after an apply --fresh whose answer was lost, this conflict can mean that run applied the file, so run politburo plan and apply with the version shown only if it lists a change. If you sent --plan-hash, check that this command calls the server and workspace you planned in, then run politburo plan again and, if it lists a change, apply with the base version and the hash it prints.",
  topology_version_moved:
    "The topology moved while the server was reading it for this one: another apply came, a refusal the reading met, such as of a caller not yet an owner or a base not yet current, was gone by the time the apply ran, or an owner's role the reading found was gone by then, so this apply was not judged as the topology now stands. The answer is stored under this command, so run politburo plan on the file to see what it would change now and, if it lists a change you want, run politburo apply again with --fresh.",
  topology_reapply_not_supported:
    "A position that keeps its key must keep its role, even if no session holds it. If the detail says position_role_changed, replace the position. Add a position with the new role under another key and remove the old position in the same file. The old session can hand over before a new session joins. A key removed that no session holds retires at once and the mail no session collected goes back to its senders; one a session holds is left to drain, its session handing its mail over, unless it is named with --terminate or covered by --terminate-removed, when its session is cut off and the mail it has not collected goes back. Shown as a key added with heldBy drain, the topology held that key before and the position it had is still draining, its session handing over: the refusal lasts until the drain ends, when its session runs politburo hand-over or a topology owner or admin runs politburo end-drain; once it ends, the same file goes through, applied with --fresh, since this answer is stored under the file's command. If there is no detail, or detail.change is position_removed, teams, memberships or roles, the server may be replaying a stored refusal. In that case, try again with --fresh. Just after a deploy, the workspace may still be running the previous version even with --fresh. Wait a few minutes for the update, then try again with --fresh.",
  topology_terminate_not_removed:
    "A key given to --terminate, shown as key, is not one the file removes, so nothing was applied: run politburo plan on the file, which lists each position it removes, and give --terminate only those, or --terminate-removed for all of them. Shown with no key, this is a stored answer to an earlier run under the same command id that named other keys: run politburo plan on the file, which names the key it refuses.",
  group_unknown: "This topology has no such group. Run politburo positions --as-person and check the group key.",
  group_joins_closed:
    "This server refused the group join. Check that it supports group sessions and retry with a fresh command id. You may need a new invite.",
  group_full: "The group has reached its ceiling. Wait for a place to open before joining again.",
  position_names_exhausted: "No unused position names remain. Tell a workspace owner.",
  position_in_group: "This position belongs to a group. Issue an invite with politburo issue-code --group instead.",
  client_too_old_for_group: "Upgrade the CLI to 0.18.0 or later before sending to a group position.",
  group_draining:
    "A position of this removed group is still draining. Wait for its hand-over or end the drain with politburo end-drain. Once all drains end, run politburo plan again and retry with politburo apply --fresh.",
  group_not_empty:
    "The group shown as key still has open positions. Once the group is empty, run politburo plan again and apply with --fresh to retry a refused apply.",
  group_role_changed:
    "The group shown as key still has open positions. Once the group is empty, run politburo plan again and apply with --fresh to retry a refused apply.",
  topology_too_large:
    "The topology exceeds its storage budget. The bytes field shows how far the count reached, allowing for the longest new ids. The budget field gives the limit in bytes. Narrow broad grants or remove unused roles and empty teams. For a first apply, consider shorter team paths or splitting independent teams into separate topologies. Renaming a team later replaces every position under it, drains active sessions and returns uncollected mail. Each new position needs a fresh invite for politburo join or a new code for politburo enrol. After a budget increase, retry a refused apply of the same file with politburo apply --fresh to avoid replaying the stored refusal.",
  topology_drain_limit_unused:
    "The command gave --drain-within, a limit for drains, and the file drains no position: it removes none a session holds, or every one a session holds is terminated, so nothing was applied or planned. Run politburo plan on the file without --drain-within, which lists each position it removes and whether a session holds it, and apply without it too. If a session comes to hold a position the file removes and does not terminate, plan again with --drain-within and apply with the same --drain-within, the hash that plan prints and --fresh, since an apply's refusal is stored under the file's command.",
  workspace_allowance_reached:
    "You have made as many workspaces as the server's owner allows you, so no topology was applied and nothing was written: each workspace you made counts, closed ones included, and so does a name where an apply of yours is still running, or one cut off in the last 10 minutes before it could say it applied nothing; an apply of yours that was refused frees its place at once. Use one of your own workspaces, or ask the server's owner to allow you more with politburo person allow, then run politburo apply again.",
  workspace_name_taken:
    "Someone else holds this workspace's name, by a workspace opened there, by an apply of theirs still running, or by one cut off in the last 10 minutes before it could say it applied nothing, so no topology was applied and nothing was written: choose another name for --workspace, or POLITBURO_WORKSPACE, and run politburo apply again. A person's refused apply frees the name at once; any other holds it for 10 minutes.",
  limit_not_yours_to_raise:
    "The topology file raises a limit on sending above its default, or sets it to none, in a workspace a person made who may not raise the limits, which holds whoever applies there, the server's owner included unless that person was removed. `place` says where, the top level or the team named, `limit` which, `value` what the file gives and `default` the most it may give here. Nothing was applied or planned, and nothing was stored: give that limit its default or less, or leave it out, and run the command again. Whether that person may raise the limits is the server's owner's to decide; once they allow it, the same command goes through. If that person was removed, only the server's owner can apply a file that raises them.",
  topology_name_mismatch:
    "The topology file names another topology than the one the command sent it for, which this CLI does not send: report it as a bug.",
  topology_plan_stale:
    "The topology or the file has changed since plan printed that hash, or the plan was made in another workspace. If you ran this same command before, with the same file, --base-version and --plan-hash, and gave no --fresh this time, this is that first run's answer, and the hash shown as current is the one plan would have printed then. Check that this command calls the server and workspace you planned in, then run politburo plan again and, if it lists a change, apply with the base version and the hash it prints.",
  topology_plan_not_owner:
    "Only an owner or admin of the topology may plan an apply over it, and only once it is applied: check the topology the file names, or ask a topology owner to bind you with politburo bind-role. A first apply needs no plan: if the topology has never been applied, as after a first apply whose answer was lost and that applied nothing, run politburo apply again, with --fresh if you gave it.",
  enrolment_code_not_owner:
    "Only an owner or admin of the topology may issue its codes: check --topology or POLITBURO_TOPOLOGY, or ask a topology owner to bind you with politburo bind-role.",
  position_unknown:
    "No position with that id is in this topology: check the id, which apply printed first on each position's line, and --topology.",
  position_retired:
    "An apply, a drain ending or a group session ending has retired that position, so no session works as it again: run politburo positions --as-person to find the positions the topology holds now. An end-drain refused this way still returns any of its mail a cut-off end left.",
  enrolment_code_lifetime_out_of_range:
    "The server refused the code's lifetime, which this CLI does not choose: report it as a bug.",
  role_binding_not_owner:
    "Only an owner of the topology may bind and unbind its roles: check --topology or POLITBURO_TOPOLOGY, and the owner token or person token.",
  role_binding_person_invalid: "For --person, give an id with 1 to 256 characters of well-formed text.",
  role_binding_already_bound: "The person already holds that role in this topology: nothing more is needed.",
  role_binding_not_bound: "The person does not hold that role in this topology: nothing more is needed.",
  role_binding_limit_reached: `The topology holds the most role bindings it may, ${ROLE_BINDINGS_MAX}: unbind one first.`,
  role_binding_last_owner:
    "A topology always keeps an owner, and this is its last: bind another owner first, then unbind this one.",
  position_list_not_owner:
    "Only an owner or admin of the topology may list its positions: check --topology or POLITBURO_TOPOLOGY, and the owner token or person token, or ask a topology owner to bind you with politburo bind-role.",
  role_invite_not_owner:
    "Only an owner or admin of the topology may issue its role invites: check --topology or POLITBURO_TOPOLOGY, or ask a topology owner to bind you with politburo bind-role.",
  role_unknown:
    "The topology has no positions of that role in that team: check --team and --role against the positions apply printed, and --topology.",
  role_invite_uses_out_of_range:
    "Give --uses a positive whole number. For a numbered role, the maximum is the number of positions it has in the team.",
  role_invite_lifetime_out_of_range:
    "The server refused the invite's lifetime, which this CLI does not choose: report it as a bug.",
  role_invite_invalid:
    "The invite is not one this workspace issued: ask an owner or admin of the topology for a new one.",
  role_invite_used:
    "Every session the invite was for has joined with it: ask an owner or admin of the topology for a new one.",
  role_invite_expired: "The invite has expired: ask an owner or admin of the topology for a new one.",
  role_invite_outdated:
    "The group or positions this invite was issued for have changed. Ask an owner or admin for a new invite.",
  role_invite_no_position:
    "Every position of the role in the team is taken, so none is free for this session: ask an owner or admin of the topology.",
  standing_invite_invalid:
    "The standing invite is not one this workspace issued: check the environment's settings, or ask an owner or admin of the topology for a new one.",
  standing_invite_not_owner:
    "Only an owner or admin of the topology issues or revokes its standing invites: check the topology named, or ask an owner or admin.",
  standing_invite_list_not_owner:
    "Only an owner or admin of the topology lists its standing invites: check the topology named, or ask an owner or admin.",
  standing_invite_replacement_not_built:
    "This server cannot replace a standing invite yet (issue #493), or it stored this refusal before it could. On a server that cannot, which refuses every run the same way, a newer server replaces it; until then an enrolment code from politburo issue-code <position> takes one position's seat. On one that stored it, run the command again with --replaces under a new command id, for the server to decide it now.",
  standing_invite_already_replaced:
    "The standing invite named with --replaces was replaced already, and only the newest invite of a chain can be replaced: name the invite that replaced it with --replaces instead.",
  standing_invite_replacement_elsewhere:
    "A replacement covers the same position or the same team and role as the invite it replaces: issue it for those, or issue an invite for other positions without --replaces.",
  standing_invite_positions_left_out:
    "The replacement leaves out positions the invite it replaces covered that are not retired, which its positions field names: such a position is in practice draining, an apply having taken it out of the role, and stops counting once its drain ends, when its session runs politburo hand-over, a topology owner or admin runs politburo end-drain or the drain's limit passes. Issue the replacement then.",
  standing_invite_seats_held:
    "The sessions that joined by the invites this one replaces hold more seats now than it allows, at the positions its positions field names, present or silent, and a replacement ends none of them: give --seats at least that many, or end a group session with politburo end-session. For numbered positions, give each position to be freed an enrolment code of its own with politburo issue-code <position>, whose session then takes it, or revoke the invite and issue one afresh without --replaces.",
  standing_invite_seats_out_of_range:
    "Give --seats from one to the group ceiling or the number of positions in the role. Use one seat when the invite allows directing.",
  standing_invite_lifetime_out_of_range: "A standing invite lasts from 1 to 365 days: give --days in that range.",
  standing_invite_revoked: "The standing invite was revoked: ask an owner or admin of the topology for a new one.",
  standing_invite_unknown:
    "The topology named has no standing invite of that id: check the id and the topology, as standing-invites lists them.",
  standing_invite_already_revoked:
    "The standing invite was revoked already, by this run's earlier one whose answer was lost or by another topology owner or admin: it admits no new session.",
  standing_invite_expired:
    "The standing invite has expired: ask an owner or admin of the topology for a new one, which keeps the seats sessions that joined by the expired one hold when they issue it with --replaces and the expired invite's id. For one position's seat, an enrolment code they give with politburo issue-code <position> takes it.",
  standing_invite_issuer_gone:
    "The person who issued the standing invite can no longer issue invites here or sign in: ask an owner or admin of the topology for a new one.",
  standing_invite_already_joined:
    "The session this one keeps already joined by the standing invite: carry on as that session, or report in again without keeping it.",
  standing_invite_outdated:
    "Every position the standing invite covers is retired, or gone from the topology: ask an owner or admin of the topology for a new one.",
  standing_invite_direct_not_allowed:
    "The role the standing invite covers may direct others, and the invite was issued without permission for that: ask an owner or admin of the topology for a new one.",
  standing_invite_no_position:
    "The standing invite has no seat free for this session now: ask an owner or admin of the topology.",
  standing_invite_join_lapsed:
    "The session this report-in was retried for is no longer its position's current one: report in again.",
  position_list_session_unknown: `The server does not know this session's position in the topology its state names: ${REPORT_IN_AGAIN}, or ask an owner of the topology.`,
  workspace_already_closed:
    "The workspace is closed already, so this changed nothing: `politburo workspace open` opens it again.",
  workspace_already_open: "The workspace is open already, so it stays open.",
  // The words of this CLI, which can end the stop: an earlier one cannot, and the server's own words say only
  // what is true for every client (#455, the owners on PR #464).
  workspace_closed:
    "The server's owner has closed this workspace, so no session works in it until they open it again. The closing itself takes nothing away. Do not run this again while it is closed. A person will say when it is open again: then run `politburo join --again`, with this session's `--position`, which takes the position back as this session.",
};

/** Who a command acts as: a session with its token, or a person with the owner token. */
export type Caller = "session" | "person";

/**
 * The codes a person is told in words of their own: those a person's mail
 * routes give of their own, as opposed to their callers' rules' and the
 * boundary's, which are said the same to a session and a person, the four
 * only a session's or a listener's token can get, and `position_draining`,
 * which a caller rule gives only a draining session's token but a person's
 * send to a draining position meets too. A session's words
 * for them talk of its position, its enrol and its charter, which a person
 * has none of, and the compiler asks for a person's when the core adds a
 * code to those routes.
 */
type PersonCode =
  | Exclude<
      RefusalOf<PersonMailOperation>["code"],
      RefusalOf<"issue_mailbox_token">["code"] | "mailbox_token_invalid" | BoundaryRefusal["code"]
    >
  | Extract<
      RefusalCode,
      | "session_token_invalid"
      | "session_replaced"
      | "session_position_retired"
      | "mailbox_token_invalid"
      | "position_draining"
    >;

// A code that only a session's call can get, which a person's call getting
// would be the server's fault, not the person's.
const SESSION_ONLY = "Only a session's call is answered so, not a person's: report it as a bug.";

/** One sentence for each code a person is told in words of their own, as `REFUSAL_SENTENCES` says them to a session. */
export const PERSON_SENTENCES: Readonly<Record<PersonCode, string>> = {
  client_too_old_for_group: REFUSAL_SENTENCES.client_too_old_for_group,
  session_token_invalid: SESSION_ONLY,
  session_replaced: SESSION_ONLY,
  session_position_retired: SESSION_ONLY,
  mailbox_token_invalid: SESSION_ONLY,
  send_not_authorised:
    "No role you hold in this topology may send that kind of message to that recipient: a topology owner or admin directs and messages its positions, and no person sends to people.",
  message_sender_unknown: SESSION_ONLY,
  message_sender_not_current: SESSION_ONLY,
  message_sender_earlier_session: SESSION_ONLY,
  message_recipient_unknown:
    "No position with that id is in this topology: check the id, which apply printed first on each position's line, and --topology.",
  message_recipient_retired:
    "An apply, a drain ending or a group session ending has retired that position, so nothing is delivered to it again: run politburo positions --as-person to find the positions the topology holds now.",
  message_recipient_session_not_current: REFUSAL_SENTENCES.message_recipient_session_not_current,
  position_draining:
    "That position is draining, since an apply no longer holds it, and only a topology owner, an admin or a position that may direct it may send to it: an owner's or admin's send to it goes through, so this is the server's fault: report it as a bug.",
  message_selection_invalid: REFUSAL_SENTENCES.message_selection_invalid,
  message_selection_stale: REFUSAL_SENTENCES.message_selection_stale,
  message_too_many_recipients: REFUSAL_SENTENCES.message_too_many_recipients,
  send_request_changed: REFUSAL_SENTENCES.send_request_changed,
  message_body_empty: REFUSAL_SENTENCES.message_body_empty,
  message_body_too_large: REFUSAL_SENTENCES.message_body_too_large,
  message_body_invalid: REFUSAL_SENTENCES.message_body_invalid,
  message_reference_invalid: REFUSAL_SENTENCES.message_reference_invalid,
  send_limit_reached:
    "A person's sends are not counted towards the limits on sending, so this is the server's fault: report it as a bug.",
  mailbox_unknown:
    "You hold no role in this topology, so you have no mailbox in it: check --topology or POLITBURO_TOPOLOGY and the owner token or person token, or ask a topology owner to bind you with politburo bind-role.",
  mailbox_session_not_current: SESSION_ONLY,
  receive_cursor_invalid:
    "The cursor is not one the server takes: run politburo inbox --as-person without --after to list from the start.",
  delivery_collection_expired:
    "The collection deadline passed. Do not act on this message. Ask the sender for a new delivery.",
  delivery_unknown:
    "No delivery with that id is in your mailbox: check the id, which politburo inbox --as-person prints first on each line. Read a delivery handed to you with politburo read --as-person, and one returned to you, which politburo inbox marks returned, with politburo fetch-return --as-person.",
  delivery_not_handed_over:
    "The delivery has not been handed over yet: read it, or list it with politburo inbox --as-person, before acking receipt.",
  delivery_receipt_already_acked: "You have already acked receipt of the delivery: nothing more is needed for receipt.",
  delivery_receipt_not_acked:
    "You have not acked receipt of the delivery: run politburo ack --as-person with the delivery id first, then run it again with --done to ack it as done.",
  delivery_processing_already_acked: REFUSAL_SENTENCES.delivery_processing_already_acked,
};

/**
 * A code that one route means otherwise than every other route does, so its
 * command says it in words of its own: `position_draining` from report-in or
 * a role invite names a position the new session was never bound to, and
 * from issuing a code a position no code can take, not the caller's own
 * position or a send's recipient. Typed over the route's own codes, so the
 * key is one the route can answer.
 */
export type OwnSentences<Name extends OperationName, Code extends string> = Readonly<
  Record<Extract<RefusalOf<Name>["code"], Code>, string>
>;

/**
 * What `enrol` and `join` say of a code or an invite whose position drains,
 * and of one refused while the workspace is closed, which stored nothing.
 */
export const REPORT_IN_SENTENCES: OwnSentences<"report_in", "position_draining" | "workspace_closed"> = {
  workspace_closed:
    "The server's owner has closed this workspace, so no session reports in to it until they open it again. This call redeemed nothing, and the closing itself takes nothing away. Do not run this again while it is closed.",
  position_draining:
    "The position this code or invite names is draining, since an apply no longer holds it: its session is handing over, and no other session can take it. Once the drain ends the position is retired, so a code for it never reports in: ask an owner of the topology which position to take now.",
};

/**
 * What `workspace close` and `workspace open` say to a person who is not the
 * deployment's owner, a topology's owner the likeliest, whom the routes refuse
 * as a caller they do not take: no bug, and no version to check (the second
 * review of PR #468).
 */
export const WORKSPACE_SENTENCES: OwnSentences<"close_workspace" | "open_workspace", "caller_not_allowed"> = {
  caller_not_allowed:
    "Only the server's owner closes or opens a workspace, with the server's owner token: a topology's owner, or any other person, cannot. Ask the server's owner to do it.",
};

/** What `issue-code` says of a position that drains. */
export const ISSUE_CODE_SENTENCES: OwnSentences<"issue_enrolment_code", "position_draining"> = {
  position_draining:
    "That position is draining, since an apply no longer holds it: its session is handing over, and no other session can take it, so no code is issued for it. Once the drain ends it is retired: issue a code for a position the topology holds now, which positions --as-person lists.",
};

/**
 * The sentence for a code, said to the caller given, or `undefined` for a
 * code neither table has. A person's own table is read first, then the one
 * both share.
 */
export function refusalSentence(code: string, caller: Caller = "session"): string | undefined {
  // Own keys only: a code such as `constructor` has no sentence.
  const person: Readonly<Record<string, string>> = PERSON_SENTENCES;
  if (caller === "person" && Object.hasOwn(person, code)) return person[code];
  const sentences: Readonly<Record<string, string>> = REFUSAL_SENTENCES;
  return Object.hasOwn(sentences, code) ? sentences[code] : undefined;
}

/**
 * A refusal's `nextAt`, or a standing invite's `retryAt`, as a time and how
 * long from now, on a line of its own, or nothing for a refusal with neither. A refusal at a rate's limit gives it in
 * milliseconds since the epoch, which a person or a session reads more easily
 * as a time (#381, step 4). It is the server's own field, so only a number is
 * taken: one the line cannot read as a time is left to the fields.
 */
export function nextAtLine(fields: Readonly<Record<string, unknown>>, now: number): string {
  const { nextAt, retryAt } = fields;
  if (typeof nextAt === "number" && Number.isFinite(nextAt)) {
    return `The earliest it might pass: ${when(nextAt)}, in ${age(nextAt - now)}, which is no promise.\n`;
  }
  // A standing invite's join refused for want of a seat names the minute a seat may come free (#491).
  if (typeof retryAt === "number" && Number.isFinite(retryAt)) {
    return `Try again from: ${when(retryAt)}, in ${age(retryAt - now)}, which is no promise.\n`;
  }
  return "";
}
