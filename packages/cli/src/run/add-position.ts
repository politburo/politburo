import { visibleLine } from "@politburo/core";
import type { Values } from "../arguments/arguments.ts";
import type { Io } from "../io/io.ts";
import { type SESSION_OPTIONS, sessionServer } from "../mail/session.ts";
import { exactVersion, SOURCE_VERSION } from "../person/issue-code.ts";
import { findState, namedPosition } from "../state/state.ts";

// Use the same local selection as status. A previous join on its own
// does not prove there is still a session for this server and workspace.
async function location(io: Io, options: Values<typeof SESSION_OPTIONS>): Promise<string> {
  const generic = "Check POLITBURO_URL, POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY.";
  const opened = await sessionServer(io, options);
  const named = namedPosition({ env: io.env, flag: options.position });
  if (!opened.ok || !named.ok) return generic;
  const { home, server } = opened.value;
  const state = await findState({ home, workspace: server.workspace, position: named.value });
  if (!state.ok || state.value.server !== server.base) return generic;
  return visibleLine(
    `This home keeps a session with POLITBURO_URL ${server.base}, POLITBURO_WORKSPACE ${server.workspace} and POLITBURO_TOPOLOGY ${state.value.topology}.`,
  );
}

export async function addPosition(io: Io, version: string, options: Values<typeof SESSION_OPTIONS>): Promise<string> {
  const pin = version !== SOURCE_VERSION && exactVersion(version) ? version : "<version>";
  return `Add a position to a running team

If you are a session, explain these steps to your person. Never ask for
their token or offer to run the commands with it. Only a topology owner
or admin can make this change. They work in their own shell.

Fill in the team and role you know. Your view may be incomplete.
Confirm the next free key against the file and plan. The names below
are examples. Replace each <...> before running a command.

1. In your own shell, politburo stands for
   npx -y @politburo/cli@${pin}
   ${pin === "<version>" ? "This build has no published version. Choose an exact published one.\n   " : ""}${await location(io, options)}
   Check these settings against your own records before using them.
   POLITBURO_OWNER_TOKEN holds your owner or person token. Keep it in
   your own shell only, never in a session's. Check the current team:
   politburo positions --as-person

   If the team already has an active, unbound position of the right role that
   nobody has joined, go straight to step 5 with that key. A quiet
   session still holds its position.

2. For a group with room under its up_to ceiling, skip the file change,
   plan and apply. Use this instead of the position invite in step 5:
   politburo issue-code --group <team/group> --cli-version ${pin}
   Hand over the prompt privately in your own words as in step 5.

3. Otherwise edit a copy of the topology file last applied. Keep every
   other key and setting. Leaving a key out removes that position.
   Under teams, in team app, change workers: { role: worker, count: 2 }
   to workers: { role: worker, count: 3 } to add app/workers-3.
   For a named position, add a new entry such as helper: { role: worker }.
   Lost the file? Use a new filename in your own shell:
   politburo topology export > recovered.yaml
   If it succeeds, run politburo plan recovered.yaml before editing.
   Expect no changes. Check the version against the first comment.
   If it moved, export again. Edit a copy and plan it again below.
   Apply ignores the comments. If export is unavailable, recover
   the original from version control or a backup.

4. Run politburo plan <file>. Check that the intended key is added and
   taken, all existing positions are kept and nothing else changes.
   Use the version after "over version" and the value after "Plan hash":
   politburo apply <file> --base-version <n> --plan-hash <hash>
   If the file or team changed, start again from the latest file and
   review a new plan. Keep the file you applied.

5. After apply succeeds, use the new key for the invite:
   politburo issue-code <key> --cli-version ${pin}
   Paste the printed prompt privately into the new session. Say in your
   own words that you want it to join. The invite is secret, works once
   and expires in one hour. Keep it out of files and shared messages.

6. The new session uses the key printed when it joined, including for
   a group. If its role's grants allow it, ask it to send a first message:
   politburo send --to <coordinator-key> --kind inform --body "Joined" --position <key>
   Without a monitor, as in Codex, the new session runs
   politburo listen --once --position <key>
   in the foreground, handles each delivery and repeats while its turn
   lasts. A person must start its next turn.

7. Run politburo positions --as-person in your own shell. Check that
   the new key has a session bound. If its role allows the message,
   check that the coordinator received it too.
`;
}
