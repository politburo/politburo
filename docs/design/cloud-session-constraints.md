# Cloud session constraints

Part of [the design](../design.md).

A listener inside a cloud session can deliver messages while the session is busy. Reaching an idle agent needs a routine fire or a notice pushed into the session. That is why wake is an ordered list of methods. The facts below are from the Claude Code docs as read on 2 December 2026, except where marked.

| Fact | Status |
| --- | --- |
| Cloud sessions have the same background command and Monitor tools as local ones | Documented |
| An unattended background command runs 30 minutes by default and 2 hours at most; a monitor runs 30 minutes at most | Documented |
| A session's VM pauses after a few minutes without activity; a paused VM can be reclaimed, and running commands are not restored | Documented |
| A message to the session restores a paused VM | Documented |
| Network access is None, Limited or Full; Limited accepts a custom list of allowed domains; all traffic passes an HTTP/HTTPS proxy | Documented |
| A repo's `.mcp.json` servers and `.claude/settings.json` hooks carry into single-repo cloud sessions | Documented |
| A routine fire is an HTTP POST with a per-routine bearer token; each fire starts a new session; limits are 100 an hour per account and 30 an hour per routine; research preview | Documented |
| `claude -p "msg" --cloud <session-id>` queues a message into an existing session; it needs a claude.ai login, and there is no HTTP equivalent | Documented |
| Channels work in local sessions only | Inferred from the docs |
| Background-task completion and scheduled self-messages wake a cloud session with nobody present | Reported by a running cloud session; not documented |
| An armed monitor keeps the VM running | Yes (test, 11 Dec 2026). An idle session without one was stopped within 5 minutes. A session with one ran through 28-minute quiet stretches |
| A stopped VM comes back as a fresh boot: files in the home directory survive, background processes do not | Observed (test, 11 Dec 2026) |
| A session with no monitor armed and nothing running is stopped, and a message restores it on a new machine | Observed (run, 17 Dec 2026): silent for 11 minutes, then woken by a message with an uptime of 67 seconds. The session-start hook fired with the source `resume`, the state in the home directory had survived, and the agent armed its listener again unprompted |
| The repository's hooks fire in a cloud session, at start and on resume, with the environment's variables | Observed (run, 17 Dec 2026). The environment's setup script had installed the dependencies before the first hook ran |
| A process a hook starts detached outlives the hook and reaches the network through the proxy | Observed (run, 17 Dec 2026): tool-use heartbeats arrived about every 5 minutes for 25 minutes with no listener running, and the position was listed as present throughout |
| A cloud session's call reaches a host that accepts TLS 1.3 only | Yes (run, 17 Dec 2026). Whether the proxy ends TLS itself or tunnels the client's connection was not measured, so this says nothing of the proxy's own TLS version |
| A cross-session message from a signed-in local session restarts a stopped VM | Observed once (test, 11 Dec 2026), after 98 minutes stopped |
| A container can restart under a session that is not idle | Observed once (test, 11 Dec 2026), about 93 minutes after boot with a monitor armed. Cause unknown |
| Whether the proxy passes WebSocket or long-poll connections | Long polls pass (run, 17 Dec 2026): receives held 45 seconds came through whole for half an hour at a time. WebSockets are still unknown |
| Whether a session can read its own session ID | Yes (probe, 5 Dec 2026), from the CLAUDE\_CODE\_REMOTE\_SESSION\_ID variable |
| A `SessionStart` hook's plain standard output on exit 0 is added to the agent's context; the event fires with `source` `startup`, `resume`, `clear`, `compact` or `fork` | Documented (hooks reference, read 17 Dec 2026). The session kit prints the charter and the listener to arm this way |
| A `PostToolUse` hook's plain standard output is not given to the agent; its standard error is, when it exits 2, after the tool has run | Documented (hooks reference, read 17 Dec 2026). The tool-use hook tells a stop this way |
| Whether `SessionStart` runs at every resume | Not always seen (23 Dec 2026, #255): after an editor's "restart extensions", a resumed session's conversation held no `SessionStart` entry (Claude Code 2.1.355 in VS Code, and 2.1.353 earlier the same day), though a compaction between ran it and `PostToolUse` ran after the resume. Whether the hook did not fire or its output was dropped is unknown; the tool-use and prompt-submit hooks tell a session its listener is gone |
| A `UserPromptSubmit` hook's plain standard output on exit 0 is added to the agent's context; exit 2 refuses the prompt | Documented (hooks reference). The prompt-submit hook tells a listener's end this way, and never ends with 2 |
| A `Stop` hook runs as each turn ends, and `{"decision":"block","reason":...}` on standard output with exit 0 keeps the session working, the reason given to the agent; the next stop of that turn carries `stop_hook_active: true` | Run in a cloud session (29 Dec 2026, #538), a hook added mid-session included. The stop hook holds a turn once this way while no listener runs, and never ends with 2 |
| A command hook runs through `sh -c` on macOS and Linux, with `$CLAUDE_PROJECT_DIR` set to the folder the session started in, and a default timeout of 600 seconds | Documented (hooks reference, read 17 Dec 2026) |
| A hook's output reaches the agent up to 10,000 characters; past that, only a preview of 2,000 and a file path | Documented (hooks reference, read 17 Dec 2026) |
| Whether the environment's setup installs dependencies before the first `SessionStart` hook runs | Unknown until the run across two accounts. The kit's session-start hook says to install them and run it again when `node_modules` is missing |
| A cloud session keeps a shell history file | No (run, 21 Dec 2026, #144): no history file exists, `HISTFILE` is unset, and nothing is written after commands, so no shell history keeps a spent invite or code pasted into a command; npm's debug log did keep `npx … join <invite>` whole (run, 24 Dec 2026, #144), which is why the prompt gives the invite on standard input (part 1 of #335) |
| `npx` reaches the npm registry through the environment's proxy with no extra setting | Yes (run, 21 Dec 2026, #144): the container's preset proxy served `npx` and the `join` it ran, in seven sessions, with no setting or step of a person's |
| How long a cached `npx` takes to start the CLI | About half a second in a cloud session (run, 21 Dec 2026, #144): `npx --prefer-offline -y @politburo/cli@0.1.0 status` took 0.538 s, then 0.498 s, on Node 22; 0.24 to 0.25 s on a laptop with Node 26. At hundreds of tool calls an hour that is minutes an hour, which is why the tool-use line starts no Node within a minute of a heartbeat (#162) |
| Node's `fetch` honours `HTTPS_PROXY` | Only when the process starts with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy`, from Node 22.21 and 24.0; never on 22.19 or 22.20 (tried, 17 Dec 2026), which `engines` therefore no longer admits. The CLI starts itself again with the setting; see "The command line" |

Two consequences follow:

- **Credentials.** A routine token can do nothing except start that routine, so the control plane always holds it. Reaching a specific live session needs a CLI sign-in credential for the account, which is narrower than a web login. The first version holds none, because the monitor test passed. A later push method would hold one and use it only for that.
- **Statelessness at the session level.** A woken session may be a new one. It must be able to rebuild its position from its mail, the thread and the system of record.

Bootstrap (#138) lets a session in any repository join a topology from one pasted line, but two things stay outside what a paste can do (19 Dec 2026):

- **The network.** An environment that limits outbound hosts must still allow the control plane's domain, one environment at a time. A paste cannot change what an environment lets through, and a call refused there fails as a network failure, which `join` reports as any command does.
- **Waking a stopped session.** A session that joined is reached only while it listens or works. Reaching one that has stopped is wake's job (package 12, #14).
