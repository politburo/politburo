export const USAGE = `Usage: politburo <command> [options]

Working as a session
  join              Report in with an invite or resume.
  enrol             Report in with an enrolment code.
  status            Check the session saved on this machine.
  charter           Read your saved role and permissions.
  fetch-charter     Update your saved charter from the server.
  positions         Find positions you can contact.
  listen            Wait for new mail and notices.
  heartbeat         Tell the server you are still here.
  hand-over         Retire your position and stop working.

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

Run politburo help <command> for options and examples.
`;

export const ENVIRONMENT = `Environment and saved state

POLITBURO_URL              Server base URL.
POLITBURO_WORKSPACE        Workspace id.
POLITBURO_TOPOLOGY         Topology name.
POLITBURO_POSITION         Saved position id (keys work on the command line).
POLITBURO_HOME             Private state directory (default ~/.politburo).
POLITBURO_OWNER_TOKEN      Owner or person token for a person's commands.
POLITBURO_ENROLMENT_CODE   Code for enrol (otherwise standard input).
POLITBURO_STANDING_INVITE  Secret for join --standing. Set the first three too.
POLITBURO_SESSION_LINK     Session web address. Set to none to omit it.
POLITBURO_LISTEN_WAIT      Maximum wait per receive, in milliseconds.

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
