# Common workflows

Part of [the design](../design.md).

Seven workflows cover day-to-day use. The first is done once by an admin; the rest recur. The web view and the CLI commands named here are proposals, not built.

## Set up a workspace

1. Deploy the control plane and sign in.
2. Register each provider account and its routine fire tokens, and state which topologies may use each account.
3. Write a topology file, run plan to see the diff, then apply.
4. Add the control plane's MCP URL to each repository's `.mcp.json`, and allow its domain in the cloud environment's network settings.

## Staff a position

A position is filled in one of three ways. In each, a single-use enrolment code carries the position, so a session never states its own role. A person issues the code; who may is for the authority check and the operations layer to decide, and in the minimum version it is the owner.

1. **Start new.** Pick a position and a template in the web view. The control plane fires the routine with the code.
2. **Attach existing.** Copy the prompt with its code and paste it into a running session. Built 19 Dec 2026 (#140): `politburo issue-code` prints the whole prompt, whose one command, `npx -y @politburo/cli@<version> join -` with the invite on standard input by a heredoc (24 Dec 2026, #335), enrols the session from the invite in it, in any repository, and prints what the session needs to take part.
3. **Agent request.** A lead calls `request_capacity` for a position in its own team. It starts at once within the team's quota, and beyond it waits for approval from a person whose role may start sessions.

The session then reports in, receives its charter and waiting messages, and arms the listener. Reporting in uses up the code and binds the session to the position with the next generation number, replacing any session bound before, whose token stops working at once (built 16 Dec 2026; see "Report-in and the role charter").

## Assign work

1. The supervisor calls `list_agents` for workers with the right repository and environment, and picks one.
2. It gives the item to that worker in the system of record, in whatever way that system records who has an item.
3. It sends the worker a directive that names the item by its reference.
4. The worker fetches the message, acks receipt and works, keeping where the work stands in the system of record.
5. The worker replies to the reply-to address when done and acks processing.

Nothing in the control plane stops two supervisors giving out one item; the system of record is where that is seen (23 Dec 2026, #295).

## Hand over or resume work

1. Before ending, a session writes where its work stands in the system of record.
2. If a session stops without warning, its presence lapses. Because the position still has open mail, the control plane wakes a replacement by firing the position's template, whether or not the stopped session had acked receipt and whether or not any new message arrives.
3. The replacement reports in to the same position and receives its unacked mail. It reads the thread separately.
4. It continues from its mail and the system of record. Nothing depends on the previous session's memory.

## Unblock an agent

1. An agent that cannot go on sends an ordinary message to a person or to the role that can clear it, such as the operators of its topology, naming the item by its reference.
2. A holder of that role reads the message and the thread.
3. That person replies in the thread, stamped with their role. A standing ruling is recorded in the system of record, so later sessions find it there.

## Change the structure

1. Edit the topology file and open a pull request.
2. Run plan in review. It names every position that would be moved, re-roled or removed, and what happens to held mail.
3. Apply after merge. Affected agents receive a "your charter changed" message that they must ack.

## Escalate across topologies

1. An on-call agent in `prod` finds a defect and messages the `build` lead over a bridge that `build` has accepted.
2. The lead reads the thread and assigns the fix inside `build` in the usual way.
3. The bridge allows messages and thread reading only. No agent in one topology can direct an agent in another.
