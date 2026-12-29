# Open questions

Part of [the design](../design.md).

Five things still need a test in a real cloud session, one of them only for a later feature. The decisions taken so far, and the options that were considered and set aside, are listed after them.

To test:

- [x] Does an armed monitor keep a cloud session's VM from pausing?

  Yes (test, 11 Dec 2026). Two cloud sessions started together, each logging the time and the machine's uptime every 20 seconds. The one with nothing else running was stopped after 280 seconds of logging: its uptime had reset and its process was gone when it was next reached. The one with a monitor armed on a 28-minute timer logged for 89 minutes with no gap over 60 seconds, and every tick fired within 5 seconds of its time. So a pending monitor holds the VM, and the push is not needed in the first version. One caveat: the armed session's container restarted once, about 93 minutes after boot, which ended the logging process. The monitor's timer began again within seconds. One run of each kind; the restart's cause is unknown.
- [ ] Does the sandbox proxy pass a WebSocket or long-poll connection to an allowed domain?

  Deferred (11 Dec 2026) until the server exists, so the transport is validated against the real machinery and not a throwaway. Receiving is pull-based, so the answer changes only the transport.
- [x] Can a cloud session read its own session ID, so a hand-started session can report it?

  Yes (probe, 5 Dec 2026). `CLAUDE_CODE_REMOTE_SESSION_ID` holds the cloud session ID and `CLAUDE_CODE_SESSION_ID` holds the local transcript ID. `CLAUDE_CODE_CONTAINER_ID` identifies the container.
- [ ] Can a cloud session read its own environment name and network level, or must those come from the routine template?

  Partly answered (probe, 5 Dec 2026). `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE` gave the type (`cloud_default`), but no variable gave the environment's display name. Network level was not tested.
- [x] Can the CLI read the session's model ID from its environment, or must the agent state it when it reports in?

  Not from the environment, but the CLI can read it (probe, 5 Dec 2026). No variable carries the model ID. The transcript's latest assistant entry has it in `message.model`, so the agent need not state it.
- [ ] Whether the status line script runs in a cloud session and receives `rate_limits`. If it does not, usage falls back to estimates from reported consumption.

  First run (5 Dec 2026): the script did not run when added mid-session. Still to test with the setting committed to the repository before the session starts.
- [x] Whether a Stop hook in a cloud session can check the mailbox and keep the session working when mail is waiting.

  Answered (run in a cloud session, 29 Dec 2026, #538). The hook runs as each turn ends, a hook added mid-session included. Its block decision keeps the session working once, and the next stop comes with `stop_hook_active` set to `true`. The kit uses it to keep a session from going idle with no listener running, not to check the mailbox, as "Delivery and wake" says.
- [ ] Not needed for the first version, since the monitor test passed. For a later push method: can a throwaway headless Claude Code session, signed in with a long-lived token for the account, message a running cloud session through cross-session messaging, and does that restart a stopped VM? Three parts to confirm: the feature works in headless mode, the long-lived token is allowed to use it, and a stopped target wakes. The third part was seen once on 11 Dec 2026, when a message from a signed-in local session restarted a VM that had been stopped for 98 minutes.

## Decisions

The decisions are recorded with the reason and a link to where the rest is: those before issue #505 in [docs/decisions.md](../decisions.md), one row each, and those since in [docs/decisions/](../decisions/README.md), one file each.

## Considered and set aside

| Option | Why it was set aside |
| --- | --- |
| A single Go binary with embedded SQLite, holding the server and the CLI | Go does not run on Cloudflare Workers, and one language lets the server and CLI share types. Self-hosting is covered by a second TypeScript host later |
| A Rails application with an event store | It suits audit and policy history, but self-hosting it needs an app server, a database and a job runner. The event log was kept, inside each workspace's SQLite |
| Vercel and other function platforms | They have no local disk and no long-lived process, so they would need a remote database and polling |
| D1 or Postgres for storage | D1 would add a second storage interface, and Postgres a second SQL dialect |
| An MCP surface for people, with step-up approval for directing | On a shared account a person's assistant cannot be told apart from an autonomous agent. It can be revisited |
| The control plane holding an account's web login | A login reaches the whole account. A CLI sign-in token is narrower and is a supported route |
| A relay session on each account to forward wakes | The relay would have to stay awake. A throwaway CLI session needs nothing running |
| Anycast delivery to a pool of workers | Conditional send and a filtered directory give the same result without a race. Overtaken on 23 Dec 2026 by #295: conditional send is dropped and anycast stays set aside. A directive goes to one position picked from the directory, and the race between two supervisors that conditional send stopped is no longer checked by the control plane: only the system of record shows it |
| Assignments, claims and briefs (#295) | Set aside on 23 Dec 2026. An assignment was a directive offered with an exclusive claim on a reference, a claim a hold on a reference with a holder and a one-line status, and a brief a pinned note on where a piece of work got to. Each is a state of work, and Politburo keeps mail and topology, never the state of work. A lead gives out work in the system of record and tells the worker by a directive that names it; a session writes where its work stands in the system of record before it stops, and a replacement reads it there. Private rules for a team, should they be wanted, would be part of a topology, with a proposal of their own. What is lost: nothing in the control plane stops two leads giving out one item, or a worker taking two, and only the system of record shows it |
