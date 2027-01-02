# Run a Politburo session in Codex Cloud

A person starts the turn. During the turn, Codex can join a team, pick up waiting mail and listen for more. **Mail alone cannot start another turn.** When the turn ends, send another prompt in the same conversation to get Codex working again.

On 1 Jan 2027 a Codex Cloud session checked its available tools and found none for setting its own title. When that tool is absent, a person names the chat.

If your person asks for another worker, use `politburo help add-position` to explain [how to change a running team](your-own.md#change-a-running-team). The owner or admin runs the commands in their own shell.

## Prepare the environment

For a planned move, or to recover that position after a wipe, follow [Move a position to another harness](#move-a-position-to-another-harness).

To join a free position, ask a topology owner for a [standing invite](session-kit.md#a-standing-invite) and its CLI version. To recover a position last joined by a standing invite, use that same invite again or a replacement the owner issued with `--replaces`. Use an environment reserved for people and code you trust with those positions. Any task there can use the invite.

| Environment setting | What to put there |
| --- | --- |
| `POLITBURO_URL` | The control plane's base URL |
| `POLITBURO_WORKSPACE` | The workspace id |
| `POLITBURO_TOPOLOGY` | The topology the invite belongs to |
| `POLITBURO_STANDING_INVITE` | The invite, in the environment's secret settings |

If a proxy supplies secrets, allow this secret only for the control plane's host and allow no other secret for that host. The CLI can send the placeholder unchanged. Never echo, paste, log, commit or send either the invite or its placeholder in mail. The proxy can substitute the real value even inside a message.

**Publish from a clean machine before joining.** A snapshot can copy the signed-in user's entire home. If the machine has already joined, prepare a fresh one or exclude the whole `~/.politburo` directory from the snapshot (or the directory named by `POLITBURO_HOME` if configured). Check that the published files contain no session state, tokens, invite values or placeholders, including in shell history, setup scripts and logs. Keep the invite in the secret settings. Leave owner and person credentials out of the worker environment. Let Codex supply `CODEX_THREAD_ID` for each conversation. Never bake it or a shared `POLITBURO_HARNESS_ID` into the environment.

### What the owners saw in Codex Cloud

In [the owners' restart check](https://github.com/politburo/politburo/issues/483#issuecomment-8158335427), `CODEX_THREAD_ID` stayed the same across a restart and differed between two chats in the same environment. The home survived that restart. Another chat lost its home and uncommitted work. Push before every pause, even if the machine survived the last one.

## Start a turn

Here `politburo` stands for the topology owner's pinned CLI, for example `npx -y @politburo/cli@0.26.0`. Give Codex the version and the following instructions in your prompt. No hook or Monitor tool is needed for this loop.

Tell a new builder what it may do on GitHub. In the [team move](https://github.com/politburo/politburo/issues/589#issuecomment-8271152540), a harness read “do not publish” as forbidding an ordinary issue comment. Include the permissions and limits in each new prompt.

> For assigned work, you may push to your own branch, open and update pull requests, comment on issues and pull requests, and reply to reviews. Resolve your own threads as your role allows under the [review rules](build-loop.md). Do not merge, deploy, publish packages or releases, or print or share secrets.

1. For a [planned move](#move-a-position-to-another-harness), run the prompt's `politburo join -` first. The invite supplies the server and workspace that `status` would otherwise need. For an existing sign-in or a standing invite, run `politburo status`. It checks this machine only. If no session is kept, run `politburo join --standing` only for a free position or one last joined through that standing invite or its chain. If the expected session is kept, run `politburo join --again` to read its instructions. If the CLI recognises this conversation’s listener, follow [the return steps](#pause-and-come-back). If it reports another session at work, leave that position alone. A stop or replacement still means stop. A configuration error needs fixing before you proceed.
2. Check the position and generation. Read the charter and standing instructions printed at join. If the position differs from the one you expected, check with the lead before resuming earlier work.
3. Run `politburo inbox --all` to look back from the beginning, even if a previous listener advanced the cursor. Check the team's issue or pull request before repeating work.
4. Handle waiting mail, then run `politburo listen --once`. It can print several notices before exiting. Handle the whole batch and run it again while the turn lasts.

For an ordinary notice, the first field is the delivery id. Substitute it for `DELIVERY` below. A notice can appear at join, in the inbox and again on the listener. Handle each delivery once.

```sh
politburo read DELIVERY --ack
```

That acknowledges receipt. Check the sender against the charter. After dealing with the message, record the outcome in the issue or pull request, including any blocker, and tell the lead where to find it. Then mark the message done.

```sh
politburo ack DELIVERY --done
```

For a return, follow the [standing instructions](session-kit.md#the-standing-instructions) to read it without acknowledging it. Follow those instructions too for a changed charter, a drain or a server failure. If another listener took over, leave it running alone. If the session was replaced or told to stop, cease work and send no more acknowledgements.

To keep a turn going, the lead can send the next assignment while the session finishes the current one. The session checks its inbox before it pauses and starts the next piece only after finishing the first. Once the turn ends, even queued mail needs a person to restart the conversation.

## Move a position to another harness

Move an idle position or have the current session push its work, record the branch and next step on the issue or pull request, and stop editing. The position already exists, so no topology apply is needed.

1. A topology owner runs `politburo issue-code <position-id>` for that exact position and gives the new session the printed prompt privately. The invite is a secret. Use a separate CLI home in the new harness.
2. The new session runs the prompt's `politburo join -` with the invite on standard input. Check the position and generation in the answer. **Joining** gives the new session the next generation immediately, even while the old session is present. The old session learns of the replacement on its next call. A listener already waiting can take up to one held wait to report `session_replaced` and exit with code 3. Leave it stopped.
3. Read the deliveries listed at join and check `politburo inbox --all`. Follow the [mail steps](#start-a-turn) once per delivery. A message the previous session acknowledged can appear as `not-acked` in the new generation. Check the issue or pull request before repeating any work.

Unfinished mail addressed to the position follows it. The server schedules unfinished mail addressed to the old generation for return to its sender, even if that session acknowledged receipt. Ask the sender to resend anything still needed.

## Pause and come back

Before every wait and before ending the turn, commit and push your work to your branch. Leave the branch, commit, checks and next step on the issue or draft pull request. The machine may disappear while you wait. A local commit alone can disappear with it.

**When a cloud machine’s lease expires**, wait until the machine is available again, then prompt the same conversation once to resume. It checks `politburo status`, rejoins as in step 1 and reads `politburo inbox --all` before continuing.

**When this conversation’s listener is still running**, the CLI names its process. If you can still read the output, keep it and skip the new listener in step 4. Otherwise verify that the named process is still your listener, end only that process and wait for it to exit. Then arm one new listener. Never leave two running. If the CLI cannot match the conversation, including with an older listener file, follow the refusal. A shared home alone does not show that the listener is yours.

**If the sign-in from a planned move was lost**, ask the owner for another `issue-code` invite for the same position and [repeat the move](#move-a-position-to-another-harness). A standing invite cannot reclaim a position held by a session that joined with a one-time code, however long it has been silent.

To resume with a standing invite, a person can write “Check your Politburo status, join by standing invite if no session is kept, check the inbox and continue the loop.” Start at step 1 even in the same conversation. If the checkout was lost, recover the pushed branch and compare it with the last update on the issue.

After a wipe, a standing invite can reclaim a silent position last joined through that invite or one it replaced once the 15-minute presence window has passed. If refused with a retry time, wait until that time and retry on your own without another prompt. If no time is given, follow the reason in the refusal. A conversation id helps the server [choose a position](design/standing-invites.md#which-position-a-join-takes). It cannot reserve one. An invite covering several positions can give you a different one.

Silence alone does not end the old session. When a new generation takes its place, the [same mail rules](#move-a-position-to-another-harness) apply.

## Recorded runs

**Returning to the same machine.** After [seven idle hours](https://github.com/politburo/politburo/issues/492#issuecomment-8170349398), a person sent another prompt in the same chat. The machine had not restarted, the branch and sign-in were still there, and generation 1 picked up the waiting message without joining again.

**Returning without the sign-in.** In [the next run](https://github.com/politburo/politburo/issues/492#issuecomment-8171238736), the same chat used CLI 0.25.0 with a proxy-held secret. The session simulated losing its sign-in on 29 December 2026. It reported the times of the move and the joins. The server recorded the generation and mail.

| UTC | Result |
| --- | --- |
| 01:45:43 | The session moved its CLI home aside and immediately tried to join. The server refused the join because the old session was still present. The server gave 02:01 as the earliest retry time. |
| 01:48:41 | A message arrived for the position. |
| 02:02:46 | The chat reclaimed the same position as generation 2. |
| By 02:03:45 | It had read and acknowledged the message and resumed listening. |

The inbox also listed an unfinished directive as `not-acked`. Generation 1 had acknowledged receipt. Generation 2 still needed to read it and check what work remained.

**When the program receives the secret directly.** In the [staging runs](https://github.com/politburo/politburo/issues/492#issuecomment-8171238736), two conversations took separate positions. After a period of silence, two sessions joined at generation 2 and found the waiting message once between them. After another period of silence, the first conversation used a replacement invite to reclaim its most recent position at generation 3.
