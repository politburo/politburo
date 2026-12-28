# Run a Politburo session in Codex Cloud

A person starts the turn. During the turn, Codex can join a team, pick up waiting mail and listen for more. **Mail alone cannot start another turn.** When the turn ends, send another prompt in the same conversation to get Codex working again.

## Prepare the environment

Ask an owner for a [standing invite](session-kit.md#a-standing-invite) and the CLI version that goes with it. Use an environment reserved for people and code you trust with those positions. Any task there can use the invite.

| Environment setting | What to put there |
| --- | --- |
| `POLITBURO_URL` | The control plane's base URL |
| `POLITBURO_WORKSPACE` | The workspace id |
| `POLITBURO_TOPOLOGY` | The topology the invite belongs to |
| `POLITBURO_STANDING_INVITE` | The invite, in the environment's secret settings |

If a proxy supplies secrets, allow this secret only for the control plane's host and allow no other secret for that host. The CLI can send the placeholder unchanged. Never echo, paste, log, commit or send either the invite or its placeholder in mail. The proxy can substitute the real value even inside a message.

**Publish from a clean machine before joining.** A snapshot can copy the signed-in user's entire home. If the machine has already joined, prepare a fresh one or exclude the whole `~/.politburo` directory from the snapshot (or the directory named by `POLITBURO_HOME` if configured). Check that the published files contain no session state, tokens, invite values or placeholders, including in shell history, setup scripts and logs. Keep the invite in the secret settings. Leave owner and person credentials out of the worker environment. Let Codex supply `CODEX_THREAD_ID` for each conversation. Never bake it or a shared `POLITBURO_HARNESS_ID` into the environment.

### What the owners saw in Codex Cloud

On 28 Dec 2026 a session joined with a network secret. The program saw only a placeholder. A change to the environment settings reached a new chat while a chat on an already running machine kept the old settings. If settings are missing, check them in a new chat. **Whether an old chat picks up changed settings after its machine restarts has yet to be tried.**

In [the owners' restart check](https://github.com/politburo/politburo/issues/483#issuecomment-8158335427), `CODEX_THREAD_ID` stayed the same across a restart and differed between two chats in the same environment. The home survived that restart. Another chat lost its home and uncommitted work. **Reclaiming the position after losing the home has yet to be tried in Codex.** The recovery steps below describe how the service chooses a position.

## Start a turn

Here `politburo` stands for the owner's pinned CLI, for example `npx -y @politburo/cli@0.24.0`. Give Codex the version and the following instructions in your prompt. No hook or Monitor tool is needed for this loop.

1. Run `politburo status`. It checks this machine only. If no session is kept, run `politburo join --standing`. If the expected session is already kept, continue with it. If told to stop, stop. A configuration error needs fixing before you proceed.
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

## Pause and come back

Before every wait and before ending the turn, commit and push your work to your branch. Leave the branch, commit, checks and next step on the issue or draft pull request. The machine may disappear while you wait. A local commit alone can disappear with it.

To resume, a person can write “Check your Politburo status, join by standing invite if no session is kept, check the inbox and continue the loop.” Start at step 1 even in the same conversation. If the checkout was lost, recover the pushed branch and compare it with the last update on the issue.

After a wipe, a new join can reclaim a matching silent position once the 15-minute presence window has passed. If refused with a retry time, wait until that time and try again. If no time is given, follow the reason in the refusal. A conversation id helps the server [choose a position](design/standing-invites.md#which-position-a-join-takes). It cannot reserve one. An invite covering several positions can give you a different one.

Silence alone does not end the old session. When a new generation takes its place, unfinished **position mail** stays with the position. Unfinished **mail to the old generation** goes back to its sender, even if the old session acknowledged receipt. Ask the sender to resend anything still needed.

## Recorded runs

Pending [#492](https://github.com/politburo/politburo/issues/492). Add the runs for a proxy-held secret and a directly supplied secret here, including the return after a wipe and a second conversation in the same environment.
