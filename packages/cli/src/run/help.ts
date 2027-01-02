import type { Options } from "../arguments/arguments.ts";
import { LISTEN_WAIT_DEFAULT, LISTEN_WAIT_MAX, LISTEN_WAIT_MIN } from "../mail/listen.ts";

const LINK_RULE = `POLITBURO_SESSION_LINK must start with https:// and a host.
Use up to 2048 visible ASCII characters with no username, password or backslash.`;

export const USAGE: string = `Usage: politburo <command> [options]

Working as a session
  join              Report in with an invite or resume.
  enrol             Report in with an enrolment code.
  status            Check the session saved on this machine.
  charter           Read your saved role and permissions.
  fetch-charter     Update your saved charter from the server.
  positions         Find positions you can contact.
  listen            Wait for new mail and notices.
  heartbeat         Tell the server you are still here.
  hand-over         Retire permanently only when draining or leaving a group.

Mail for sessions and people (people use --as-person)
  inbox             List notices without waiting.
  read              Show a message and its sender.
  ack               Confirm receipt or finish handling a message.
  send              Send a directive or an update.
  sent              Check what happened to mail you sent.
  fetch-return      Read mail that came back.

Running a topology
  topology          Export the current topology as YAML.
  plan              Preview changes to a topology.
  apply             Put a topology file into effect.
  bind-role         Give someone a role.
  unbind-role       Remove someone's role.
  issue-code        Create an invite for a session.
  standing-invites  List reusable invites and their status.
  revoke-invite     Stop new joins with a standing invite.
  end-drain         Retire a draining position immediately.
  end-session       End a group session immediately.
  init              Prepare repository settings for session hooks.
  hook              Run a session hook for the harness.

Running a deployment
  person            Manage people, credentials and workspace limits.
  workspace         Close or reopen a workspace.

General
  web               Open the sign-in page in your browser.
  version           Print the CLI version.
  help              Show commands or explain a topic.

  politburo help environment    Settings, saved state and exit codes.
  politburo help add-position   Add a worker to a running team.

${LINK_RULE}

Run politburo help <command> for options and examples.
`;

export const ENVIRONMENT: string = `Environment and saved state

POLITBURO_URL              Server base URL.
POLITBURO_WORKSPACE        Workspace id.
POLITBURO_TOPOLOGY         Topology name.
POLITBURO_POSITION         Saved position id (keys work on the command line).
POLITBURO_HOME             Private state directory (default ~/.politburo).
POLITBURO_OWNER_TOKEN      Owner or person token for a person's commands.
POLITBURO_ENROLMENT_CODE   Code for enrol (otherwise standard input).
POLITBURO_STANDING_INVITE  For join --standing. Set URL, workspace and topology.
POLITBURO_SESSION_LINK     Session web address. Set to none to omit it.
POLITBURO_LISTEN_WAIT      Receive timeout in ms (default ${LISTEN_WAIT_DEFAULT}).

${LINK_RULE}

Keep secrets out of command lines. A joined session uses its saved location
when the environment leaves it unset. A token alone never selects person mode.

Exit codes
  0 done
  1 refused, or no saved session for status
  2 usage error
  3 this session must stop
  4 fault, network failure or lost output. The server may have acted.
Read the error before retrying. A second send can deliver a duplicate.

https://github.com/politburo/politburo/blob/main/docs/cli.md#environment
`;

type Page = {
  readonly args?: string;
  readonly summary: string;
  readonly options?: string;
  readonly example?: string;
  readonly warning?: string;
  readonly anchor?: string;
};

const TAKE = "  --take-from-session-at-work  Claim a position with a running listener.";
const LINK = "Set POLITBURO_SESSION_LINK=none in the harness to omit your session URL.";
const ESCAPES =
  "Hidden characters print as escapes, counted on standard error.\nThe option --json gives the text exactly.";
const CHANGE = `  --terminate <key>       Terminate this removed position. Repeat for more.
  --terminate-removed     Cut off all removed positions. Active sessions otherwise drain.
  --drain-within <d>      Limit drains to 15m–30d (default unlimited).`;
const ROLE = `  --person <id>           Person whose role changes.
  --role owner|admin      Role to change (default owner).`;

const pages: Readonly<Record<string, Page>> = {
  join: {
    args: "(- | --again | --standing)",
    summary: "Report in and save your session. Use - to read an invite on standard input.",
    options: `  --again                 Show saved instructions and charter again.
  --position <key|id>     Select a saved session with --again.
  --standing              Use POLITBURO_STANDING_INVITE with POLITBURO_URL,
                          POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY.
${TAKE}`,
    example: "join - < private-invite",
    warning: `Never put an invite on the command line. Only take over your own listener
or a position you have permission to take. Check inbox before listening.
${LINK}`,
  },
  enrol: {
    summary: "Report in with POLITBURO_ENROLMENT_CODE or a code on standard input.",
    options: TAKE,
    warning: `Take over only your own listener or with permission.
${LINK}`,
  },
  send: {
    summary: "Send a message and print its id. Choose one address type.",
    options: `  --to <key|id>           One position.
  --session <generation>  Limit --to to one generation (requires an id).
  --to-team <path>        Current sessions on a team.
  --to-group <key>        Current sessions in a group.
  --to-session <id>@<n>   One generation each. Repeat for up to 30 positions.
  --to-people             All owners and admins.
  --to-owners             Owners only.
  --to-admins             Admins only.
  --kind direct|inform    Defaults to direct for a position, inform for people.
                          Required for team, group or --to-session.
  --body <text>           Message (default standard input).
  --body-file <path>      Read a file instead.
  --reference <uri>       Link to the work.
  --collect-within <d>    With --to, return if no receipt in 15m–30d.`,
    example: 'send --to demo/lead --kind inform --body "Ready"',
    warning: "If standard input supplies a token, give the body separately. Retrying can send twice.",
  },
  inbox: {
    summary: "List notices and returns after the saved cursor without waiting.",
    options: `  --advance               Save the new cursor for this session.
  --all                   Start at the beginning and mark unacknowledged notices.
  --unread                Find all notices missing this session's receipt.
  --after <cursor>        Person only. Start after this cursor (default 0).`,
    warning: `After "server failing:", run every 15 minutes until inbox lists results,
even an empty list. A refusal or listener output cannot end this check.
Read and ack each notice once. Use fetch-return once per return.`,
  },
  read: {
    args: "<delivery>",
    summary: "Show the sender and message. Use the first id on a notice.",
    options: "  --ack                   Confirm receipt after printing, except during a drain.",
    example: "read <delivery> --ack",
    warning: `${ESCAPES}
During a drain, use ack <delivery> only for mail you will handle.`,
  },
  "fetch-return": {
    args: "<delivery>",
    summary: "Show a message that came back and why. Returns need no ack.",
    warning: ESCAPES,
  },
  sent: {
    args: "[<delivery>]",
    summary: "Check one delivery or list up to 20 recent deliveries, newest first.",
    options: `  --not-acked             Show outstanding receipts, excluding returns.
  --before <cursor>       List earlier deliveries.
  --message <id>          Show one message and all its deliveries.
  --as-person             Check personal mail with --message only.`,
    warning: "Mail to one session can return after receipt until it is marked done.",
  },
  ack: {
    args: "<delivery>",
    summary: "Confirm receipt of a message. Record work separately in the issue tracker.",
    options: "  --done                  Finish handling the message instead of confirming receipt.",
    example: "ack <delivery> --done",
    warning: "Mark done only after handling or passing on the message. This closes delivery.",
  },
  listen: {
    summary: "Print delivery id, message id and cursor for each notice. Save each cursor.",
    options: `  --once                  Exit after the first batch of notices or returns.
  --wait <ms>             Hold each request for ${LISTEN_WAIT_MIN}–${LISTEN_WAIT_MAX} ms.
                          Default POLITBURO_LISTEN_WAIT or ${LISTEN_WAIT_DEFAULT}.`,
    warning: `Run read <delivery> --ack for each notice. Handle "returned:" with
fetch-return. Notices can repeat on restart. Stop on exit 3.
For "draining:" see help hand-over. For "server failing:" see help inbox.`,
  },
  heartbeat: { summary: "Tell the server once that your session is alive. Success is silent." },
  charter: { summary: "Read your saved role and permissions offline." },
  "fetch-charter": { summary: "Fetch, save and print the current charter for your position." },
  positions: {
    summary: "List your position and those you can contact. Use inform for 'may message'.",
    options: `  --as-person             Show all positions, listener status and groups.
  --waiting               As a person, show waiting or lapsed mail without a listener.`,
  },
  "hand-over": {
    summary: "Retire your position permanently. Only group members can leave without draining.",
    warning: `Keep listening until hand-over, then stop. Finish or report work first.
After "draining:", act before the deadline. Calls fail after it expires.
Tell your lead and the contacts in positions what remains. If none are
listed, use send --to-people (older servers use send --to-owners).
Use the same position throughout.
During a drain read --ack skips receipt. Use ack <delivery> only for
mail you will handle. Report unfinished mail even if a prior session took it.
For mail addressed to your session, ack as done after handling or passing
it on. Otherwise it returns at hand-over or expiry, even after receipt.
Groups return all unfinished mail. Other positions return unclaimed mail.`,
  },
  status: { summary: "Check the saved session offline. Exit 1 means none, 3 means stop." },
  hook: {
    args: "session-start|tool-use|prompt-submit|stop",
    summary: "Run a session kit hook from Claude Code settings.",
    options: "  --hook-input            Read harness JSON from standard input. Otherwise read nothing.",
  },
  init: {
    summary: "Preview the session kit settings for the repository root.",
    options: `  --write                 Write .claude/settings.json instead.
  --replace               Replace hooks written by init.
  --here                  Target the current folder, required in a subfolder.
  --cli-version <v>       Use the project's pin or this CLI. Specify it from source.
  --hooks-only            Omit new permission rules.
  --allow-bare            Also trust plain politburo on PATH. Hooks still use npx.`,
    warning: "Review allow rules. Keep owner and person tokens out of the session's reach.",
  },
  apply: {
    args: "<file>",
    summary: "Apply a YAML or JSON topology. Print its version and position ids.",
    options: `  --base-version <n>      Version to replace (default 0).
  --plan-hash <hash>      Require an unchanged plan. Required for termination.
${CHANGE}
  --fresh                 Start a new request instead of retrying the same one.`,
    example: "apply team.yaml --base-version 2 --plan-hash <hash>",
    warning: `Plan with matching options first. After apply, removed sessions can
hand over while draining. Termination cuts off access immediately.`,
  },
  plan: {
    args: "<file>",
    summary: "Preview a topology change without saving it. Print the hash for apply.",
    options: CHANGE,
  },
  topology: {
    args: "export",
    summary: "Export the current topology as YAML. Check the version with plan before applying.",
    example: "topology export > team.yaml",
  },
  "issue-code": {
    args: "[<position>]",
    summary: "Create an invite for a position by key or id, a team role or a group.",
    options: `  --team <path>           Select a team with --role.
  --role <name>           Invite sessions to free positions of this role.
  --group <key>           Invite sessions to a group instead.
  --uses <n>              Role or group joins (default 1).
  --standing              Issue a reusable invite instead of counting uses.
  --seats <n>             Concurrent standing seats. Required for roles, groups default to 1.
  --days <n>              Standing lifetime in days, 1–365 (default 90).
  --replaces <id>         Revoke the old standing invite and keep its seats.
  --allow-direct          Allow a directing role with one standing seat.
  --command-id <id>       Replay a request (default new id).
  --cli-version <v>       Prompt version (default this CLI, required from source).`,
    example: "issue-code --team demo --role worker",
    warning: "Output contains a secret. Give it privately to the intended recipient only.",
  },
  "standing-invites": { summary: "List standing invites, coverage, expiry and usage without revealing secrets." },
  "revoke-invite": { args: "<id>", summary: "Block new joins with this standing invite. Existing sessions stay." },
  "bind-role": { summary: "As an owner, give a person a topology role.", options: ROLE, anchor: "roles" },
  "unbind-role": { summary: "As an owner, remove a person's topology role.", options: ROLE, anchor: "roles" },
  person: {
    args: "add <name>|allow <id>|list|remove <id>|renew <id>",
    summary: "As deployment owner, manage people, their tokens and workspace allowances.",
    options: `  --workspaces <n>        Workspace limit for add or allow, 0–100 (add defaults to 0).
  --raise-limits yes|no   Allow higher sending limits (add defaults to no).
  --command-id <id>       Retry add, allow or renew (default new id).`,
    example: "person allow <id> --workspaces 2",
    warning: `Add and renew print secrets. Renew invalidates previous tokens immediately.
Remove needs POLITBURO_OWNER_TOKEN and confirmation on stdin. It can close workspaces.`,
  },
  "end-drain": {
    summary: "Retire a draining position immediately, even with mail outstanding.",
    options: "  --position <key|id>     Draining position, or retired position by id only.",
    warning: "A retired id returns any mail left by interrupted retirement even on exit 1.",
  },
  "end-session": {
    args: "<group-position-key-or-id>",
    summary: "End an active group session immediately as an owner or admin.",
    warning: "This retires the position and returns all unfinished mail, even after receipt.",
  },
  web: {
    summary: "Open a five-minute sign-in link in your default browser.",
    options: "  --url <origin>          Server without a path (default POLITBURO_URL).",
    warning: "Continuing replaces your previous sign-in and clears drafts.",
  },
  workspace: {
    args: "close|open",
    summary: "As deployment owner, stop all workspace sessions or let them resume.",
    options: "  --yes                   Close without asking for confirmation.",
    warning: "Opening can make you a topology owner. Stopped sessions must resume themselves.",
  },
  version: { summary: "Print the installed CLI version." },
  help: {
    args: "[<command>|environment|add-position]",
    summary: "Show the index or one topic. Options select local context for add-position.",
    example: "help send",
  },
};

const shared: Readonly<Record<string, string>> = {
  url: "  --url <url>             Server (default POLITBURO_URL).",
  workspace: "  --workspace <id>        Workspace (default POLITBURO_WORKSPACE).",
  position: "  --position <key|id>     Session (default POLITBURO_POSITION, id only).",
  "as-person": "  --as-person             Use your own mailbox.",
  topology: "  --topology <name>       Topology (default POLITBURO_TOPOLOGY).",
  json: "  --json                  Print JSON.",
};

export function commandUsage(command: string, options: Options): string | undefined {
  const page = Object.hasOwn(pages, command) ? pages[command] : undefined;
  if (!page) return undefined;
  const lines = [
    `Usage: politburo ${command}${page.args ? ` ${page.args}` : ""}${Object.keys(options).length ? " [options]" : ""}`,
    page.summary,
    "",
  ];
  const own = page.options?.split("\n") ?? [];
  lines.push(...own);
  for (const [key, description] of Object.entries(shared)) {
    if ((command === "listen" && key === "as-person") || (command === "help" && key === "json")) continue;
    if (Object.hasOwn(options, key) && !own.some((line) => line.startsWith(`  --${key} `))) lines.push(description);
  }
  if (lines.length > 3) lines.push("");
  if (page.example) lines.push(`Example: politburo ${page.example}`);
  if (page.warning) lines.push(page.warning);
  if (page.example || page.warning) lines.push("");
  lines.push(`https://github.com/politburo/politburo/blob/main/docs/cli.md#${page.anchor ?? command}`);
  return `${lines.join("\n")}\n`;
}

/** Try one adjacent swap in a known name. Never print the supplied topic. */
export function suggestedCommand(topic: string | undefined): string | undefined {
  return Object.keys(pages).find(
    (name) =>
      name.length === topic?.length &&
      [...name].some((letter, i) => name.slice(0, i) + name.slice(i + 1, i + 2) + letter + name.slice(i + 2) === topic),
  );
}
