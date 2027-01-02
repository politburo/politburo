import { type Options, parseOptionsAndMaybeOne } from "../arguments/arguments.ts";
import { CHARTER_OPTIONS, charter } from "../charter/charter.ts";
import { ENROL_OPTIONS, enrol } from "../enrol/enrol.ts";
import { EXIT, type ExitCode } from "../exit-code/exit-code.ts";
import { failUsage } from "../failure/failure.ts";
import { FETCH_CHARTER_OPTIONS, fetchCharter } from "../fetch-charter/fetch-charter.ts";
import { HAND_OVER_OPTIONS, handOver } from "../hand-over/hand-over.ts";
import { HEARTBEAT_OPTIONS, heartbeat } from "../heartbeat/heartbeat.ts";
import { HOOK_OPTIONS, hook } from "../hook/hook.ts";
import { INIT_OPTIONS, init } from "../init/init.ts";
import type { Io, PrintingIo } from "../io/io.ts";
import { JOIN_OPTIONS, join } from "../join/join.ts";
import { ACK_OPTIONS, ack } from "../mail/ack.ts";
import { FETCH_RETURN_OPTIONS, fetchReturn } from "../mail/fetch-return.ts";
import { INBOX_OPTIONS, inbox } from "../mail/inbox.ts";
import { LISTEN_OPTIONS, LISTEN_WAIT_DEFAULT, LISTEN_WAIT_MAX, LISTEN_WAIT_MIN, listen } from "../mail/listen.ts";
import { READ_OPTIONS, read } from "../mail/read.ts";
import { SEND_OPTIONS, send } from "../mail/send.ts";
import { SENT_OPTIONS, sent } from "../mail/sent.ts";
import { SESSION_OPTIONS } from "../mail/session.ts";
import { APPLY_OPTIONS, apply } from "../person/apply.ts";
import { END_DRAIN_OPTIONS, END_SESSION_OPTIONS, endDrain, endSession } from "../person/end-drain.ts";
import { EXPORT_OPTIONS, topology } from "../person/export.ts";
import { ISSUE_CODE_OPTIONS, issueCode } from "../person/issue-code.ts";
import { PERSON_OPTIONS, person } from "../person/people.ts";
import { PLAN_OPTIONS, plan } from "../person/plan.ts";
import { bindRole, ROLE_OPTIONS, unbindRole } from "../person/role.ts";
import {
  REVOKE_INVITE_OPTIONS,
  revokeInvite,
  STANDING_INVITES_OPTIONS,
  standingInvites,
} from "../person/standing-invite.ts";
import { WEB_OPTIONS, web } from "../person/web.ts";
import { WORKSPACE_OPTIONS, workspace } from "../person/workspace.ts";
import { POSITIONS_OPTIONS, positions } from "../positions/positions.ts";
import { STATUS_OPTIONS, status } from "../status/status.ts";
import { addPosition } from "./add-position.ts";

// The command line's dispatch: the first argument names the command, and the
// rest are its options. The entry point gives the process's own streams and
// environment; a test gives its own.

/** A part of the usage text, and the commands it is about. */
type Section = { readonly commands: readonly string[]; readonly text: string };

const SESSION_SECTIONS: readonly Section[] = [
  {
    commands: ["join"],
    text: `  join - | join <invite>
            Report in with an invite, as a topology owner's issue-code prints it,
            keep the session's state and where it joined, and print what
            the session needs: where it joined, its position, the
            listener to arm, the standing instructions and the charter.
            Give the invite on standard input with -, from a heredoc, so
            it is in no command line; as an argument it is still read,
            for prompts printed before it came on standard input. Any of
            POLITBURO_URL, POLITBURO_WORKSPACE and POLITBURO_TOPOLOGY set
            must name what the invite does. Afterwards a session's
            commands use where it joined for what the environment leaves
            unset.
              --again            Print it all again, without a call but
                                 where this home kept the stop of a
                                 closed workspace, when it asks the
                                 server once whether it is open again. While a
                                 listener for the position runs on this
                                 machine, it prints one paragraph instead,
                                 binds nothing and ends with 1.
              --position <id>    With --again, the position whose session
                                 to print, when a home keeps several.
              --take-from-session-at-work
                                 Print the position's texts and keep a
                                 binding claim on it, which the kit's
                                 tool-use hook takes to bind this session,
                                 even while a listener for it runs on this
                                 machine: for the session at work after a
                                 compaction, whose own listener that is,
                                 or when a person says to take the
                                 position, as one may for a session
                                 resumed.
              --standing         Report in with the standing invite in
                                 POLITBURO_STANDING_INVITE, sent as it is
                                 set, at the server and workspace that
                                 POLITBURO_URL and POLITBURO_WORKSPACE
                                 name, with POLITBURO_TOPOLOGY set too, all
                                 four required. The session joins the
                                 invite's own topology, as the server
                                 answers, and says so where
                                 POLITBURO_TOPOLOGY names another. The
                                 harness's conversation id, where it sets
                                 one, keys what this home keeps, so the
                                 next join in the same conversation goes
                                 on with the same session. Takes no
                                 invite, --again or --position.
`,
  },
  {
    commands: ["enrol"],
    text: `  enrol     Report in with an enrolment code and keep the session's state.
            The code comes from POLITBURO_ENROLMENT_CODE or standard input.
            When the code gives back a session whose listener runs on this
            machine, it prints one paragraph, binds nothing and ends with 1.
              --take-from-session-at-work
                                 Bind and print all the same, as join's
                                 option of that name does.
`,
  },
  {
    commands: ["send"],
    text: `  send      Send a message from the session, and print its id.
              --to <position>                 The recipient: a position's key,
                                              such as app/workers-1, or its id.
              --to-team <path>                Current sessions on one team.
              --to-group <key>                Current sessions in one group.
              --to-session ID@GENERATION      Repeat for up to 30 positions.
              --to-people                     All owners and admins, once each.
              --to-owners                     Owners only.
              --to-admins                     Admins only.
              --session <generation>          With --to and a position's id, never
                                              its key: only the session of that
                                              generation, as read names a sender's;
                                              it comes back if that session ends
                                              before it is acked as done.
              --kind direct|inform            Default: direct to a position, inform to people.
              --body <text> | --body-file <path>
                                              The body; standard input if neither.
              --collect-within <duration>     With --to, optionally --session.
                                              Receipt due in 15m to 30d, e.g. 1h30m.
                                              Prints the UTC deadline after the id.
                                              Without a receipt ack in time the
                                              message comes back, even if read.
              --reference <uri>               A URI the message points at.
            Choose one address. For any multicast form give --kind,
            and expect the message id then each delivery id, one per line.
              send --to-group app/builders --kind inform --body "Update"
              send --to-team app --kind inform --body "Update"
              send --to-session a@1 --to-session b@2 --kind direct --body "Claim first"
`,
  },
  {
    commands: ["inbox"],
    text: `  inbox     List the notices after the saved cursor, one line each:
            delivery, message, cursor, and the returns of mail sent, with
            "returned" after the cursor. Never waits.
              --advance   Keep the cursor after what was listed.
              --all       List from the start instead, with "not-acked"
                          after the cursor of each notice whose receipt
                          this session has not acked.
              --unread    List every notice whose receipt this session
                          has not acked, before the saved cursor too,
                          however many pages back.
            After the listener's "server failing:" line, run it about
            every 15 minutes until it lists, empty or not. A notice or a
            "returned:" line from the listener does not end it, since as it
            starts the listener prints again what this session has not
            acked, which can come before a receive works. None of "server
            answering:", "draining:" and "charter changed:" shows that mail
            moves, since each can
            come before a receive works; and a listener armed again
            counts afresh, so it may never print "server answering:". A
            refusal from inbox does not end the wait for mail. inbox
            keeps no cursor unless given --advance, so the listener may
            print again what it lists: read and ack each notice once,
            and read each return once with fetch-return.
`,
  },
  {
    commands: ["read"],
    text: `  read <delivery>
            Print a message: kind, sender, to for mail sent to one session,
            reference, then the body. The
            sender is named by its position's key, where the server gives it.
            A character of the body that would not show as sent is printed
            as an escape, on a terminal, a pipe or a file alike, and one
            line on standard error says how many; --json gives the text
            exactly.
            Mail sent to one session alone has a "to:" line naming its
            generation: it goes back to its sender if that session ends
            before it is acked as done, so ack it as done once dealt with
            or passed on.
  --ack     Then ack receipt, once the message is printed; a message that
            could not be printed is not acked, and one acked as done
            already is said to be so on standard error, but for --json.
            While the position drains it acks nothing, and says so on
            standard error, with the time the drain ends by and how long
            is left when its apply gave it a limit: ack <delivery> acks
            receipt of mail you will deal with.
`,
  },
  {
    commands: ["fetch-return"],
    text: `  fetch-return <delivery>
            Print a message this session sent that came back: kind,
            recipient, reference, when it was sent and returned and why,
            then the body, its hidden characters escaped as read prints
            them, and said on standard error; --json gives the text exactly.
            Needs no ack.
`,
  },
  {
    commands: ["sent"],
    text: `  sent [<delivery>]
            List the mail this session sent, newest first, at most 20,
            one line each: delivery, message, the recipient by its
            key (by its id where the server gives none, or the people
            by their role), and what became of it in words, for a
            return why it came back, then the reference. With a
            delivery id, that delivery alone. When more follow,
            standard error says how to list them; --json gives each
            delivery's cursor, kind and recipient's id.
              --not-acked         Only those whose receipt no session
                                  acked and which did not come back.
              --before <cursor>   List those before it.
              --message <id>      Show the recorded address and all deliveries
                                  of one message, including session generations
                                  and whether returned mail had receipt acked.
                                  Only the original sender has access.
              --as-person         With --message, act as the sending person.
              --topology <name>   With --as-person, default POLITBURO_TOPOLOGY.
            Mail sent to one session, with send --session, can still come
            back once its receipt is acked, until that session acks it as
            done, so --not-acked is no sign it is in hand.
`,
  },
  {
    commands: ["ack"],
    text: `  ack <delivery>
            Ack receipt; with --done, ack that you are done with the
            message instead, so a later session is not handed it when it
            reports in. It says nothing of the work it asked for: say
            where that stands in the system of record, and tell whoever
            directs you there.
`,
  },
  {
    commands: ["listen"],
    text: `  listen    Wait for mail and print a line for each notice as it arrives:
            delivery, message, cursor. Keeps the cursor after each line,
            so run again it carries on from there. Runs until interrupted,
            or, started again by the CLI to use a proxy, until the process
            that started it ends, or until a line it writes to standard
            error while it goes on listening is lost, when it ends
            with 4.
              --once          Exit after the first notices or returns, which
                              may be ones printed again.
              --wait <ms>     How long each receive may be held, from
                              ${LISTEN_WAIT_MIN} to ${LISTEN_WAIT_MAX}. Default: POLITBURO_LISTEN_WAIT,
                              else ${LISTEN_WAIT_DEFAULT}.
            When the server says the session's charter changed, fetches and
            keeps it and prints a line that begins "charter changed:", or
            with --json {"charter":{"changed":true,"version":N,"kept":K}}.
            When the server says the position drains, prints a line that
            begins "draining:", or with --json {"draining":true}, once a run.
            When its apply gave the drain a limit, the line says the time it
            ends by and how long is left, and the JSON adds "drainEndsBy",
            that time, and "drainLeft", the time left, both in milliseconds.
            A message this session sent that came back is a line that begins
            "returned:", or with --json {"returned":{...}}, in its place
            among the notices; read it with fetch-return.
            Once every call has failed for ten minutes, prints a line that
            begins "server failing:", or with --json
            {"server":{"failing":true,"seconds":N}}, and asks every five
            minutes; when the server answers again, prints a line that
            begins "server answering:", or with --json
            {"server":{"answering":true}}. Neither ends --once.
            As it starts, prints again each notice through the cursor whose
            receipt this session has not acked, and each return printed and
            not yet fetched, but for those it printed again in the last ten
            minutes, which it prints once that time has passed if it is
            still running. A run prints no line twice. A server from before
            #523 cannot list the notices, so then it prints again only the
            returns: inbox --all lists the rest.
            A person is never notified, so --as-person is refused.
`,
  },
  {
    commands: ["heartbeat"],
    text: `  heartbeat Tell the server the session is alive; prints nothing when
            heard. One call, never made again after a failure.
`,
  },
  {
    commands: ["charter"],
    text: `  charter   Print the charter kept, by enrol or fetch-charter, without a call.
`,
  },
  {
    commands: ["fetch-charter"],
    text: `  fetch-charter
            Fetch the session's charter at the topology version its
            position is at now, keep it in place of the one kept, and
            print it as charter does. The server records the handover.
`,
  },
  {
    commands: ["positions"],
    text: `  positions List the positions of the session's topology it may send to,
            and its own, one line each: key, team, role, id,
            generation or unbound, how long and since when it drains
            when a re-apply removed it, present or not present, when
            last heard from (which may be up to a minute behind), and
            may direct, may message (send to it with the kind inform)
            or this session.
`,
  },
  {
    commands: ["hand-over"],
    text: `  hand-over Retire this position and stop working as it. A group
            session can leave without a drain. Report unfinished work
            first. All its mail without a processing ack goes back,
            including mail it took. Keep the listener armed until
            hand-over and stop it afterwards.
            A numbered position must be draining. Open mail cannot hold it
            back, so finish or report what you can first. Run again
            after a lost answer, it says the position is already
            retired and ends with 0.
            To hand over after a "draining:" line: when the line gives
            a time, hand over before it, since the drain ends then by
            itself and the session's calls are refused after; finish
            or put down what you are doing, tell whoever directs you,
            and inform the positions that positions lists, or the
            owners and admins with send --to-people when it lists none
            (send --to-owners on older servers), of what is unfinished
            and where it stands. From then on read --ack acks no receipt, and
            says so: ack receipt, with ack <delivery>, only of what
            you will deal with. Mail no session of the position acked
            receipt of goes back to its sender at the hand-over, or
            when that time passes; mail an earlier session acked does
            not, even if this one never did: deal with it, or tell
            whoever directs you it is unfinished. Mail sent to this
            session alone, which read shows with a "to:" line, goes
            back at the hand-over, or when that time passes, unless
            acked as done, receipt acked or not: ack it as done once
            you have dealt with it or passed it on. Keep the listener
            armed until you run hand-over, and never again after; a
            later "draining:" line asks nothing more. A session that
            holds several positions gives each of these commands the
            same position as here.
`,
  },
  {
    commands: ["status"],
    text: `  status    Say, without a call, whether a session is kept here for the
            server and workspace, for which position, and whether it is
            bound to a session; for a binding claim no hook bound, why
            that may be and what to do; for a session told to stop, that
            first. Exits 0 when one is kept and not told to stop, 1 when
            none is, 2 for a usage error, which includes no server
            configured, and 3 when the session kept was told to stop.
`,
  },
  {
    commands: ["hook"],
    text: `  hook session-start, hook tool-use, hook prompt-submit, hook stop
            The session kit's hooks, for a project's Claude Code settings.
            session-start prints the charter kept, the standing
            instructions and the listener to arm, or how to report in;
            tool-use starts a heartbeat at most once a minute, detached,
            tells the agent after every tool call once one learned the
            session was replaced, its position retired or its workspace
            closed, and tells it,
            once a hook a minute and a half after the first still finds
            it so, then again each ten minutes, when its listener has
            not written when it said it would; prompt-submit tells only that
            the listener stopped, in one short line, and prints nothing
            else; stop, as a turn ends, holds it once with a block
            decision on standard output when the position certainly has
            no listener, so the agent arms one. They do nothing when
            POLITBURO_URL is unset and no session joined here, and end
            with 0 whatever goes wrong,
            but tool-use telling the agent, with 2, as Claude Code reads
            a hook's exit; prompt-submit and stop always end with 0. Given
            --hook-input whose input names the session, a state bound to
            another session gets one line from session-start or tool-use
            in place of the charter, instructions and heartbeat (tool-use
            may first say a binding claim or a lapsed marker could not be
            taken away); without a session id a hook has nothing to
            compare.
              --hook-input         Read the harness's input for the hook,
                                   as JSON, from standard input: the kit's
                                   hook lines give it. Without it the hook
                                   reads nothing and binds nothing.
`,
  },
  {
    commands: ["init"],
    text: `  init      Print the settings that run the session kit's hooks,
            through the published CLI with npx, and with --write write
            them to .claude/settings.json at the repository's top, for
            the sessions that run there, to review and commit. A harness
            runs the hooks of the folder a session runs in, so a session
            in any other folder, a subfolder included, needs --here.
            Each hook starts nothing unless the state folder holds
            sessions. A file with a person's own hooks for SessionStart
            or PostToolUse is refused, never merged into; a person's own
            UserPromptSubmit hooks are left as they are, the prompt hook
            to be joined to them by hand; with --replace, hooks exactly
            as an init wrote them are replaced, and the prompt hook
            joined among a person's own is moved, one copy kept. A CLI
            before 0.7.0 has no prompt hook: none is written for it; the
            one an init wrote is taken away with --replace, and one
            joined among a person's own is left for them to take away.
            The stop hook is written for a CLI after 0.25.0 alone, the
            same way: a person's own Stop hooks are left as they are, the
            stop hook to be joined to them by hand, and one joined among
            them is named, never moved. Its other settings are kept.
            Where package.json at that top names @politburo/cli at one
            exact version, as a dependency or a development one, the
            hooks run that version, and init adds
            to permissions.allow one rule for each command a session runs,
            run as ./node_modules/.bin/politburo from the folder's root,
            leaving the person's own rules as they are: a harness's
            classifier then judges none of them, so the text of a message
            a session sends is not looked at before it goes. The rules
            allow a session's commands, which can act as a person where an
            owner token or a person token is in its environment or in a
            file it can read, so keep both kinds out of the environment of
            a session that runs under these rules, and out of any file it
            can read.
            They never allow the commands that change the team, the
            server's people or settings: apply, plan, topology, issue-code,
            bind-role, unbind-role, end-drain, end-session, person,
            workspace and init.
            Rules an earlier init wrote stay where this one writes none, to
            be removed by hand.
            Anywhere else, or with --hooks-only, it writes the hooks
            and no rules for ./node_modules/.bin/politburo, and says
            what to add unless --hooks-only was given. --allow-bare
            writes its rules for plain politburo with or without a pin,
            and is refused with --hooks-only.
            It never edits package.json and installs nothing.
              --write              Write the file instead of printing it.
              --replace            Put this version's hooks in place of
                                   the ones an init wrote.
              --here               Write into the folder init runs in,
                                   for the sessions that run in it: any
                                   folder that is no repository's top,
                                   a subfolder of one included.
              --cli-version <v>    The CLI version the hooks run, 0.3.0
                                   or later, since an older CLI refuses
                                   the --hook-input the lines pass.
                                   Default: this CLI's own, which run
                                   from source is none: then give it.
                                   Where package.json pins the CLI, that
                                   version, and naming another is refused.
              --hooks-only         Write the hooks alone, and no allow
                                   rules, where package.json pins the CLI.
              --allow-bare         Also allow a session's commands run as
                                   plain politburo, for a CLI installed on
                                   the PATH. These rules name no version:
                                   they trust whatever politburo comes
                                   first there. The hooks still run npx.
`,
  },
];
const PERSON_SECTIONS: readonly Section[] = [
  {
    commands: ["apply"],
    text: `  apply <file>
            Apply a topology file, YAML or JSON, to the topology it names,
            and print the version and a line per position: id, key.
            Over an applied topology, give its version as the base: the
            apply may add positions, keeping every one there and its id,
            remove positions, and change the teams, memberships and
            roles. A kept key keeps its role. To change roles, add a
            position with the new role under another key and remove
            the old position. After the apply, the old session can hand
            over during the drain before the new session joins.
            A key removed that no session holds retires at once, the mail
            no session collected going back to its senders. One a session
            holds is left to drain, its session handing its mail over and
            what it has not collected going back once it ends, unless it
            is terminated: its session is then cut off from the server and
            the mail it has not collected goes back, but its process runs
            on until stopped where it runs. A key removed and added again
            gets a new id.
            Lowering a group ceiling ends no sessions. Removing a group
            drains its members except those terminated. All unfinished
            group mail goes back when each position retires. Wait for
            the last drain to end before adding the group back.
              --base-version <n>   The version it replaces. Default: 0.
              --terminate <key>    Terminate this key removed rather than
                                   leave it to drain; give it once for
                                   each key, with --plan-hash. Default:
                                   none.
              --terminate-removed  Terminate every key the file removes,
                                   with --plan-hash.
              --drain-within <d>   How long each session left to drain
                                   has to hand over, such as 90m, 12h or
                                   1d12h: from 15m to 30d. Once it has
                                   passed, the drain expires: its session
                                   is cut off and the mail it has not
                                   collected goes back. Refused when the
                                   apply drains no key. Default: none,
                                   and a drain lasts until it ends.
              --plan-hash <hash>   The hash plan printed: the apply is
                                   refused if the topology, the file or
                                   a session at a key it removes has
                                   changed since. Needed to terminate,
                                   from a plan run with the same
                                   --terminate or --terminate-removed.
                                   Default: none, and no such check.
              --fresh              Send a new command id, for a re-run
                                   after a refusal whose cause is put
                                   right. Without it the id is made from
                                   the file, the base, the plan hash,
                                   the keys to terminate and the drain's
                                   limit when they are given, so a
                                   re-run of the
                                   same file with the same hash is a
                                   retry, and a refusal comes back as
                                   it was the first time, its current
                                   version or hash included.
`,
  },
  {
    commands: ["topology"],
    text: `  topology export
            As an owner or admin, print the current topology as YAML.
            Save it to a file and run plan first. Apply ignores the version
            comment. Match the plan version to the comment or export
            again. Give --base-version and --plan-hash explicitly.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
              --url <url>          Server URL.
              --workspace <name>   Workspace to read.
`,
  },
  {
    commands: ["plan"],
    text: `  plan <file>
            Read a topology file as apply does and print, without applying
            it, every change it makes to the version applied, each marked
            taken or refused as an apply over that version would judge it,
            whether that apply goes through, each position of that version
            with whether it is kept, whether a session is bound and how
            many deliveries to it are open, which no one has acked as
            done, the directives no grant in the file covers,
            which still stand, the positions draining and since when, and
            the plan's hash to give apply. A read: nothing is stored.
            Each position removed says whether it retires at once, drains
            or is terminated, with the mail that goes back and when its
            session was last heard from. Each group shows its open count
            and how many must leave before another session can join.
              --terminate <key>    Plan the apply that terminates this key
                                   removed; give it once for each key.
              --terminate-removed  Plan the apply that terminates every
                                   key the file removes.
              --drain-within <d>   Plan the apply that gives its drains
                                   this limit, which the hash covers.
`,
  },
  {
    commands: ["issue-code"],
    text: `  issue-code <position>
            Issue an enrolment code for a position, named by its key or
            its id, and print the prompt to paste into the session that
            is to staff it, with its invite; the code's expiry goes to
            standard error, with a line asking you to say in your own
            words, when you paste it, that you want the session to join.
            With --json, the answer with the code and the invite, and no
            prompt.
              --cli-version <v>    The CLI version the prompt's npx line
                                   names. Default: this CLI's own, which
                                   run from source is none: then give it.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
              --command-id <id>    Run again with the same id, it prints
                                   the same code and invite. Default: a new id, and
                                   a new code, each run.
`,
  },
  {
    commands: ["issue-code"],
    text: `  issue-code --team <team> --role <role> [--uses <n>]
            Issue a role invite instead: one invite that each of up to n
            sessions joins with, each taking a free position of the role
            in the team (default 1, at most the role's positions there).
            Takes the options above but a position.
  issue-code --group <team/name> [--uses <n>]
            Invite sessions to a group. The use count defaults to 1.
            A group session can leave with hand-over.
`,
  },
  {
    commands: ["issue-code"],
    text: `  issue-code --standing <position> | --standing --team <team> --role <role>
  issue-code --standing --group <team/name> [--seats <n>]
            Issue a standing invite instead, for an environment whose
            sessions join at the start of each conversation: it counts
            no uses, can give a session its old position back, and
            lasts until it expires or is revoked. Prints the four
            settings to give the environment, the invite among them as
            its one secret, and the command a prompt tells a session to
            run. Takes the options above but --uses.
              --seats <n>          With --team and --role, and needed
                                   there: how many of the role's
                                   positions its sessions may hold at
                                   once. For a group, defaults to one
                                   and cannot exceed its ceiling.
              --days <n>           Its lifetime, 1 to 365. Default 90.
              --replaces <id>      Renew that standing invite: the new
                                   one revokes it and keeps the seats
                                   its sessions hold. It covers the
                                   same position, group or team and role, and
                                   may name a revoked or expired invite.
              --allow-direct       Allow a role that may direct, which
                                   then holds one seat.
`,
  },
  {
    commands: ["standing-invites"],
    text: `  standing-invites
            List a topology's standing invites: what each covers, its
            positions, its expiry, revoke or replacement, its last use
            and any reason joins by it are refused. Never their text.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
`,
  },
  {
    commands: ["revoke-invite"],
    text: `  revoke-invite <id>
            Revoke a standing invite, named by its id: it admits no new
            session, and the sessions that joined by it stay until they
            leave. A standing invite that issue-code --standing gives
            with --replaces <id> keeps their seats; one given without
            it cannot take them, and an enrolment code issue-code
            gives for a position takes its seat.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
`,
  },
  {
    commands: ["bind-role", "unbind-role"],
    text: `  bind-role, unbind-role
            Bind a person to a role in a topology, or unbind them.
              --person <id>        Their person id.
              --role owner|admin   Default: owner. Only owners may bind roles.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
`,
  },
  {
    commands: ["person"],
    text: `  person add <name>
            Add a person to the server, as its owner, and print their
            token, with what to hand them: the server, a workspace and
            the bind-role line that gives them a role. Nothing keeps the
            token: only a run with the command id it prints shows it again.
            A name that begins with a dash goes after --.
              --workspace <name>   The workspace the hand-over names.
                                   Default: POLITBURO_WORKSPACE.
              --command-id <id>    Run again with the same id, it prints
                                   the same person and token, and refuses
                                   another name or another --workspaces
                                   or --raise-limits. Default: a new id,
                                   and a new person, each run.
              --workspaces <n>     How many workspaces of their own they
                                   may make, 0 to 100, each by applying
                                   a topology where no one has. Default:
                                   0.
              --raise-limits yes|no
                                   Whether a topology in a workspace they
                                   made may raise the limits on sending.
                                   Default: no.
  person allow <person>
            Set a person's allowance, as the server's owner: the
            --workspaces and --raise-limits that person add takes, either
            or both, changing only what it names. A yes taken back
            holds from the next plan or apply in a workspace they made.
              --command-id <id>    Run again with the same id, it changes
                                   nothing more. Default: a new id.
  person list
            List the server's people, with how many workspaces each
            made of how many they may, and whether they may raise the
            limits, and each workspace
            someone else made, with the positions it heard from and the
            events it wrote in a day.
  person remove <person>
            Remove a person from the server: show which topologies
            the server's owner would take over, where no owner who
            can sign in would be left, and which workspaces would close.
            Servers that report remaining roles also show who can
            unbind them. Read standard input and remove the person
            only if it says yes. Their token stops at once.
            The owner token comes from POLITBURO_OWNER_TOKEN alone. Run
            again, it finishes a removal cut off, moving nothing twice.
  person renew <person>
            Print a new token for a person, as the server's owner,
            once: every token of theirs from before then reads as
            nobody, and their roles, mail and workspaces stay. Refused
            for a person who was removed.
              --workspace <name>   As for person add.
              --command-id <id>    Run again with the same id, it renews
                                   nothing more and prints their current
                                   token. Default: a new id, which renews
                                   again.
`,
  },
  {
    commands: ["end-session"],
    text: `  end-session <group-position-key-or-id>
            An owner or admin can end an active group session at once.
            Use its key or id. If the key is beyond the first ten pages
            of positions, give its id. The position retires,
            disappears from the list and returns all unfinished mail,
            including mail the session took. A spare invite use can fill
            the place again.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
`,
  },
  {
    commands: ["end-drain"],
    text: `  end-drain End the drain of a position, whatever its session has done,
            which retires it: for a session that will not hand over.
            Mail it has not acked does not hold it back. On a position
            already retired, named by its id, it is refused and ends
            with 1, but still returns any mail a cut-off end of its
            drain left; a key names a draining position alone.
              --position <key|id>  The draining position, or by its id
                                   one retired.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
`,
  },
  {
    commands: ["web"],
    text: `  web       Open a five-minute sign-in link in your default browser.
            Choose Continue to sign in with your owner or person token.
            This replaces the previous sign-in and clears drafts.
              --url <origin>    The server origin. Default: POLITBURO_URL.
`,
  },
  {
    commands: ["workspace"],
    text: `  workspace close
            Stop every session in the workspace, for the server's
            owner token alone: each is refused, and told to stop, until
            the workspace is opened. It takes nothing away, no binding,
            code or mail. It lists first what it will stop, and closes
            only when you type yes at the terminal or give --yes.
              --yes                Close without asking.
  workspace open
            Let the sessions of a closed workspace come back. It wakes
            nobody, and makes you an owner of each topology there with
            no owner who can sign in, as after a removal closed it, and
            names each one: a stopped session comes back when it runs
            join --again.
`,
  },
  {
    commands: ["positions"],
    text: `  positions --as-person
            List every position of a topology, one line each, as a
            session's positions does but without how it may address it,
            and with whether its mail is read: how much waits that the
            session now bound has not acked receipt of, when its
            listener last asked (up to five minutes behind), whether it
            listens, and "mail waiting, no listener" when mail has
            waited past the window with no listener asking (once a
            position has been listed for about 15 minutes, it stays
            listed, its mail read or not, until a listener asks, a new
            session takes the position or the position retires; a
            session that has just reported in may be listed so at once,
            for mail that waited past the window before it came, until
            its listener asks or it acks that mail, since report-in is
            no ask). A recorded lapse says "no listener asked since
            its mail lapsed", even after new mail arrives. An older
            server or a reason this CLI does not know gives "mail
            needs attention". Each warning says what to do: tell a
            session still present to listen, open one
            that is gone again, give a position no session holds one
            with an invite, or run end-drain for uncollected mail
            left at retirement. Mail taken but unfinished that stays
            there is counted separately. Its sender may need to
            send it again. A position
            whose drain ended is listed as retired until an apply adds
            its key again, and one draining with no session present
            names end-drain. Last comes the web address the position's
            session gave, when it gave one, which the server keeps as
            the session's own word and does not check.
            Groups follow with role and ceiling, unless --waiting.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
              --waiting            Only the positions whose mail waits
                                   with nobody listening, or whose mail
                                   lapsed with no listener asking
                                   since; a server that does not
                                   report it ends with 1.
`,
  },
  {
    commands: ["send", "read", "fetch-return", "ack"],
    text: `  send, read, fetch-return, ack --as-person
            Act on the person's own mailbox instead of a session's.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
            A person's send takes --session too, beside a position's
            id, with the generation positions --as-person gives for it.
            With the token on standard input, send's body comes from --body
            or --body-file.
`,
  },
  {
    commands: ["inbox"],
    text: `  inbox --as-person
            List the person's own mailbox instead of a session's.
              --topology <name>    Default: POLITBURO_TOPOLOGY.
              --after <cursor>     List after it. Default: 0. The cursor
                                   to pass next goes to standard error;
                                   nothing is kept.
`,
  },
];
const OTHER_SECTIONS: readonly Section[] = [
  {
    commands: ["version"],
    text: `  version   Print the CLI's version.
`,
  },
  {
    commands: ["help"],
    text: `  help      Print this text. <command> --help, or -h, prints the part
            about that command.
  help add-position  How to add a worker to a running team, offline.
            Session options such as --position select local context.
`,
  },
];

const PERSON_HEADING = `A person's commands, with the owner token or a person token from
POLITBURO_OWNER_TOKEN or standard input:
`;

const SERVER_OPTIONS_TEXT = `Options for the server, the workspace and the output:
  --url <base>        The server's base URL. Default: POLITBURO_URL.
  --workspace <id>    The workspace. Default: POLITBURO_WORKSPACE.
  --json              Print JSON for scripts instead of lines for people.
`;

const SESSION_OPTIONS_TEXT = `Options for a command a session runs:
  --position <id>     Which enrolled position to act as, when a workspace
                      has several: its id, or its key, such as
                      app/workers-1. Default: POLITBURO_POSITION, which
                      takes an id alone. An owner token or person token in
                      the environment never makes it act as a person.
`;

/**
 * How a session sends its web address, or none. The invite's prompt says a
 * session's `--help` tells how to send none, and the one command it is given
 * is `join`, so the commands that report in carry this paragraph too (#335).
 */
const SESSION_LINK_TEXT = `A session's calls carry its web address, for a topology owner's list: from
POLITBURO_SESSION_LINK, an https:// address of visible ASCII, at most
2048 characters, with no user name, password or backslash, else, in a Claude Code cloud session, the address its
id gives. Set it to a value that does not check, such as none, to send
none; enrol and join then say so in one line. Set it in the environment
the session's harness starts with: where a repository has the session
kit's hooks, they and the heartbeat they start call too, and a setting
on one command covers that command alone.
`;

/** The commands whose help carries the link's paragraph: those that report in. */
const REPORTS_IN: ReadonlySet<string> = new Set(["join", "enrol"]);

const ENDING = `State is kept in POLITBURO_HOME, else ~/.politburo.

${SESSION_LINK_TEXT}
Exit codes: 0 done, 1 refused, 2 usage error, 3 this session must stop,
4 a fault or network failure (running the command again is safe, except
send, which may then send the message twice, join --standing where the
harness gives no conversation id, which may then take a second seat,
apply --fresh, a new
command each run, which is refused as a version conflict if the first was
applied, person add, which adds a second person unless run again with
the same name, --workspaces and --raise-limits and the --command-id its
failure names, and person renew,
which renews again, ending the token the first run made, unless run again
with the --command-id its failure names). 4 also ends every
command that calls the server when a call that succeeded could not be
written to standard output, and standard error then says what the call
did, and what running it again does where that matters; issue-code has
then issued a code no one saw, which lapses unused unless it is run again
with the same --command-id. Such a command that would end with 0 ends with
4 when a line it wrote to standard error was lost; what it printed on
standard output then stands, and an invite issue-code printed is live. listen ends with 0 when interrupted or when the process that
started it again for a proxy ends, its cursor kept, and with 4 at once when
a line it writes while it goes on listening is lost; it waits out faults
and network failures instead of ending. status ends with 1 when no session
is kept, and with 3 when the one kept was told to
stop, as a heartbeat that is told to stop does.
`;

const texts = (sections: readonly Section[]): string => sections.map((section) => section.text).join("");

const USAGE: string = [
  "Usage: politburo <command> [options]\n\nCommands:\n",
  texts(SESSION_SECTIONS),
  "\n",
  PERSON_HEADING,
  texts(PERSON_SECTIONS),
  "\n",
  texts(OTHER_SECTIONS),
  "\n",
  SERVER_OPTIONS_TEXT,
  "\n",
  SESSION_OPTIONS_TEXT,
  "\n",
  ENDING,
].join("");

/**
 * One command's part of the usage text: its sections, a person's under
 * their heading, and the options it shares with others, as the options it
 * parses say. `undefined` for a command that has none.
 */
function commandUsage(command: string): string | undefined {
  const about = (sections: readonly Section[]): string =>
    texts(sections.filter((section) => section.commands.includes(command)));
  const own = `${about(SESSION_SECTIONS)}${about(OTHER_SECTIONS)}`;
  const person = about(PERSON_SECTIONS);
  if (own === "" && person === "") return undefined;
  const options = optionsOf(command);
  const takes = (name: string): boolean => Object.hasOwn(options, name);
  return [
    `Usage: politburo ${command} [options]\n\n`,
    own,
    person === "" ? "" : `${own === "" ? "" : "\n"}${PERSON_HEADING}${person}`,
    // The shared parts follow from the options the command parses, so its help
    // cannot name one it refuses or leave out one it takes.
    takes("url") && takes("workspace") && takes("json") ? `\n${SERVER_OPTIONS_TEXT}` : "",
    takes("position") && !describesPosition(`${own}${person}`) ? `\n${SESSION_OPTIONS_TEXT}` : "",
    REPORTS_IN.has(command) ? `\n${SESSION_LINK_TEXT}` : "",
    "\nRun politburo help for every command, where state is kept and the exit codes.\n",
  ].join("");
}

/**
 * Whether a command's sections describe --position themselves, as join's
 * does: by an option line of their own. A prose line never begins with an
 * option, so a mention in prose does not count.
 */
export function describesPosition(sections: string): boolean {
  return /^ +--position /m.test(sections);
}

/**
 * Whether the arguments ask for help, with --help or -h before any `--`.
 * Checked before a command parses its options, so the parser never answers
 * them as an unknown option, and nothing given is repeated.
 */
function asksForHelp(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/** Whether the command calls the server, and so needs the network as the environment names it. */
export function callsServer(command: string | undefined): boolean {
  const named = command === undefined ? undefined : commandNamed(command);
  return named?.calls === "server";
}

/** Whether the command runs until it is stopped, and so ends by itself on a signal, keeping its state first. */
export function endsOnSignal(command: string | undefined): boolean {
  return command === "listen";
}

/**
 * Who runs a command: a session, which `init` writes an allow rule for, a
 * person, whose commands change the team, the deployment's people or
 * settings and so stay with a harness's classifier or the person, or the
 * harness itself, as a hook.
 */
type Caller = "session" | "person" | "harness";

/**
 * A command: what runs it, the options it parses, from which its help is
 * made, and who runs it. One that calls the server is given no plain
 * `stdout`, so it prints through `print` and can tell an output that closed
 * after the server took the command (#285); the mark is the one list of which commands call the
 * server, which the entry point also reads to look for a proxy.
 */
export type Command =
  | {
      readonly calls: "server";
      readonly run: (io: PrintingIo, args: readonly string[], version: string) => Promise<ExitCode>;
      readonly options: Options;
      readonly caller: Caller;
    }
  | {
      readonly calls: "nothing";
      readonly run: (io: Io, args: readonly string[], version: string) => Promise<ExitCode>;
      readonly options: Options;
      readonly caller: Caller;
    };

const COMMANDS: { readonly [command: string]: Command } = {
  join: { calls: "server", run: join, options: JOIN_OPTIONS, caller: "session" },
  enrol: { calls: "server", run: enrol, options: ENROL_OPTIONS, caller: "session" },
  send: { calls: "server", run: send, options: SEND_OPTIONS, caller: "session" },
  inbox: { calls: "server", run: inbox, options: INBOX_OPTIONS, caller: "session" },
  read: { calls: "server", run: read, options: READ_OPTIONS, caller: "session" },
  "fetch-return": { calls: "server", run: fetchReturn, options: FETCH_RETURN_OPTIONS, caller: "session" },
  sent: { calls: "server", run: sent, options: SENT_OPTIONS, caller: "session" },
  ack: { calls: "server", run: ack, options: ACK_OPTIONS, caller: "session" },
  listen: { calls: "server", run: listen, options: LISTEN_OPTIONS, caller: "session" },
  apply: { calls: "server", run: apply, options: APPLY_OPTIONS, caller: "person" },
  plan: { calls: "server", run: plan, options: PLAN_OPTIONS, caller: "person" },
  topology: { calls: "server", run: topology, options: EXPORT_OPTIONS, caller: "person" },
  "issue-code": { calls: "server", run: issueCode, options: ISSUE_CODE_OPTIONS, caller: "person" },
  "bind-role": { calls: "server", run: bindRole, options: ROLE_OPTIONS, caller: "person" },
  "unbind-role": { calls: "server", run: unbindRole, options: ROLE_OPTIONS, caller: "person" },
  person: { calls: "server", run: person, options: PERSON_OPTIONS, caller: "person" },
  heartbeat: { calls: "server", run: heartbeat, options: HEARTBEAT_OPTIONS, caller: "session" },
  charter: { calls: "nothing", run: charter, options: CHARTER_OPTIONS, caller: "session" },
  "fetch-charter": { calls: "server", run: fetchCharter, options: FETCH_CHARTER_OPTIONS, caller: "session" },
  status: { calls: "nothing", run: status, options: STATUS_OPTIONS, caller: "session" },
  positions: { calls: "server", run: positions, options: POSITIONS_OPTIONS, caller: "session" },
  "hand-over": { calls: "server", run: handOver, options: HAND_OVER_OPTIONS, caller: "session" },
  "end-drain": { calls: "server", run: endDrain, options: END_DRAIN_OPTIONS, caller: "person" },
  "end-session": { calls: "server", run: endSession, options: END_SESSION_OPTIONS, caller: "person" },
  "standing-invites": {
    calls: "server",
    run: standingInvites,
    options: STANDING_INVITES_OPTIONS,
    caller: "person",
  },
  "revoke-invite": { calls: "server", run: revokeInvite, options: REVOKE_INVITE_OPTIONS, caller: "person" },
  web: { calls: "server", run: web, options: WEB_OPTIONS, caller: "person" },
  workspace: { calls: "server", run: workspace, options: WORKSPACE_OPTIONS, caller: "person" },
  hook: { calls: "nothing", run: hook, options: HOOK_OPTIONS, caller: "harness" },
  // init writes an allow rule for each session command, and names the person's it never allows, so it is given both from this table.
  init: {
    calls: "nothing",
    run: (io, args, version) =>
      init(io, args, version, { session: sessionCommandNames(), person: personCommandNames() }),
    options: INIT_OPTIONS,
    caller: "person",
  },
};

/** The names of the commands the dispatch runs, so the help tests can check they cover every one. */
export function commandNames(): readonly string[] {
  return Object.keys(COMMANDS);
}

/** The commands that call the server, in the table's order: those a test of what is printed of a server's text walks (#130). */
export function serverCommandNames(): readonly string[] {
  return Object.entries(COMMANDS).flatMap(([name, command]) => (command.calls === "server" ? [name] : []));
}

/** Whether a command parses `option`, as its help says. */
export function takesOption(command: string, option: string): boolean {
  return Object.hasOwn(optionsOf(command), option);
}

/** The commands a session runs, in the table's order: those `init` writes an allow rule for. */
export function sessionCommandNames(): readonly string[] {
  return Object.entries(COMMANDS).flatMap(([name, command]) => (command.caller === "session" ? [name] : []));
}

/** The commands a person runs, in the table's order: those `init` says its rules never allow. */
export function personCommandNames(): readonly string[] {
  return Object.entries(COMMANDS).flatMap(([name, command]) => (command.caller === "person" ? [name] : []));
}

/** The command a name runs, looked up through `Object.hasOwn`, since the name comes from the command line. */
function commandNamed(name: string): Command | undefined {
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
}

/** Options for shared usage text. Topic selection for `help` is handled separately. */
function optionsOf(command: string): Options {
  return commandNamed(command)?.options ?? {};
}

export async function run(io: Io, version: string): Promise<ExitCode> {
  const [command, ...args] = io.argv;
  const help = command !== undefined && asksForHelp(args) ? commandUsage(command) : undefined;
  if (help !== undefined) {
    io.stdout(help);
    return EXIT.ok;
  }
  const named = command === undefined ? undefined : commandNamed(command);
  if (named !== undefined) return named.run(io, args, version);
  switch (command) {
    case "version":
    case "--version":
      io.stdout(`politburo ${version}\n`);
      return EXIT.ok;
    case "help": {
      const topic = parseOptionsAndMaybeOne({ args, options: SESSION_OPTIONS, what: "a help topic" });
      if (!topic.ok || (topic.value.argument !== undefined && topic.value.argument !== "add-position")) {
        return failUsage(io, {
          json: false,
          message: "Unknown help topic or options. Available topics: add-position.",
        });
      }
      io.stdout(topic.value.argument === undefined ? USAGE : await addPosition(io, version, topic.value.values));
      return EXIT.ok;
    }
    case "--help":
    case "-h":
      io.stdout(USAGE);
      return EXIT.ok;
    default:
      io.stderr(USAGE);
      // The command is not repeated: it may be a secret pasted in the wrong place.
      return failUsage(io, {
        json: false,
        message: command === undefined ? "No command given." : "An unknown command.",
      });
  }
}
