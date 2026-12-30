# Groups

Part of [the design](../design.md).

**A group** (designed 30 Dec 2026, [#559](https://github.com/politburo/politburo/issues/559), part of [#332](https://github.com/politburo/politburo/issues/332); a proposal for the owners to agree, and nothing of it is built) is a role in a team with a ceiling and no numbered positions: "builders, up to 10". A session joins it and leaves it. Today a team that wants another builder needs an apply for each numbered position, and a builder that leaves keeps its number filled until an owner retires it.

This page starts from #332's answers of 24 and 25 December and from what has been built since: mail to one session of a position ([#360](https://github.com/politburo/politburo/issues/360)), returns that say whether a session took the mail, and [standing invites](standing-invites.md), whose join rules already say what a group should do. The questions that are the owners' to answer are in [the last section](#questions-for-the-owners), each with a recommendation.

## The model

**A group is an entry of the topology file with `up_to` in place of `count`:**

```yaml
teams:
  politburo:
    lead: { role: lead }
    builders: { role: worker, up_to: 6 }
    reviewer: { role: worker }
```

`up_to` is the ceiling, from 1 to `POSITION_COUNT_MAX`, 100, and it counts toward the topology's `POSITIONS_MAX` as a `count` does. The group's role counts as held in its team from the apply that adds the group, even while no one has joined, so the grant set and each charter count it as they count a numbered position's: a builder that joins can write to its lead, and the lead's charter names the role it may direct. An apply that changes a group's `role` while the group holds open positions is refused as `group_role_changed`, since its sessions would keep the old role while new joins took the new one; the owner waits for the group to empty, or removes it and adds it again. An entry with both `count` and `up_to` is refused, and `count` keeps its meaning: numbered positions, made by an apply. So no file changes meaning under anyone's feet, and a team becomes a group only when an owner edits its file to say so. The group's key is the entry's key, such as `politburo/builders`.

**A join opens a position in the group.** The position is like any other: it has an id, a role, a mailbox, sessions bound to it by generation, and the grants its role holds over its team. Three things set it apart:

- **A join made it, not an apply.** It exists from the join until its session ends, and an apply neither adds it nor keeps it.
- **Its key is the group's, a dot, and a name drawn at the join:** `politburo/builders.maple-otter`. Keys in the file are ASCII letters, digits, `_` and `-` joined by `/`, so a dot can never meet a key the file makes, and no word list has to be checked against a file. The key parser, `parsePositionKey`, refuses a dot today, so the release that first reads a group's events widens it.
- **It is never bound again by another agent.** When its session ends, it retires. The one exception is the session that comes back to it after losing its home, below, which is the same agent by the evidence the standing invite already uses. An enrolment code is refused for a group's position, as `position_in_group`, since redeeming one would put a different agent in its place, with its name and its mail.

This is the smaller design builders-1 put to #332: a place in a group is a position minted at the join and retired at the session's end. The reviewer's objection was that `PositionCreated`, `RoleInviteIssued` and `TopologyApplied` each assume an apply made every position. That holds, and [the events](#the-events) give each a new version. What it buys is that everything built for positions works for a group's at once: grants and the authority check, the inbox, receive and the listener, acks, `sent`, last heard, wake, the send limits, drains, returns and their alarm, and a released CLI, which is handed a position id as it always was.

**An apply carries a group's open positions forward,** as it carries every kept position to its version. A send throws when a party that is not draining is at another version than its topology, and so does the list for the session asking, so a group's positions left at an older version would fault at every send after the first apply of any change. `TopologyApplied` v7 lists each open position of a group under `kept`, by key and id, read from `group_positions` when the apply is decided, so the policy finds their streams from the event alone, as it does for a numbered position.

**The name is the two words,** `maple-otter`, and it is never used again in the workspace. It is shown with its group in front, `builders.maple-otter`, so it says at a glance what the session does, as the maintainer decided. Two lists of 256 words give 65,536 names; at 20 joins a day that is nine years. A draw that meets a used name draws again. The words are plain plants, foods, colours and animals, with none that is also a person's first name. A session that comes back to its position after losing its home keeps the name, since it is the same position; its generation tells its runs apart, as now.

**Who can write to it.** Anyone whose grants reach the group's role in its team can write to one of its positions, by id or key, or to one session of it, by its generation, as #360 built. Nobody writes to the group itself: no message waits for "whichever builder joins next". A lead that wants work done by the next builder to join keeps it in the system of record and directs the builder once it has joined. Whether a group should have such an address is [question 3](#questions-for-the-owners).

**What happens to its mail when it ends.** Its position retires, and every open delivery goes back to its sender, the ones its session took included, with `taken` saying which. This is the maintainer's second answer of 25 December: the sender is told when the session a message was for took it and ended before it was done. For a single position, mail its session took still waits for the next holder, as now, since a next holder will come. A group's position has none, so nothing it took can wait. The processing ack stays, the maintainer's first answer: it is how the server knows which mail is done.

**A session ends** in one of four ways, each of which retires its position:

1. **It leaves,** with `hand-over`, which today only a draining session may run. In a group any session may. It tells whom it needs to of what is unfinished first, as a drain's session does now.
2. **An owner ends it,** with `end-session <key>`, which retires the position at once and returns its mail as an owner's end of a drain does.
3. **A standing invite's join takes its place** by rule 3, below.
4. **An apply removes the group,** which drains every position in it, as removing a key does today.

Silence ends nothing. A silent session holds its position until one of the four, which is why [joining](#joining) gives a way back.

## The events

Each new version is written only where the event says what its older version cannot, so a deployment with no group writes, at every apply, invite and return, the versions it writes today. That costs each of these events a second writer, one for a group and one for the rest, and buys a rollback line that does not move until a group is used (see [rollback](#older-clis-and-servers-and-a-rollback)). Each version comes in a change of its own, and is read by one release before any release writes it.

| Event | Stream | Change |
| --- | --- | --- |
| `TopologyApplied` v7 | topology | Its normalised document may hold `up_to`. It adds `groups`, each a key with its ceiling, lists each open position of a group under `kept`, and adds `groupsRetired`, each a key with the ids of the positions it drained or terminated, so the plan, the hash and the fold have them all. Written only by an apply whose document, or whose version before, holds a group. |
| `PositionCreated` v2 | position | Adds `origin`, `{ kind: "join", group, name, credential }`, and is written only for a position a join opened. `topologyVersion` stays, for a join the version current when the join was decided, since the position's state, the list's column and its charter start from it. An apply's position is still written as version 1. |
| `PositionRetired` v2 | position | Written only for a group's position that its session's end retired, and adds `ended`: `{ by: "hand_over" \| "owner" \| "replaced", generation }`. `topologyVersion` stays, the version the position was at, since the answers to `hand-over` and `end-drain` give `retiredIn` from it and a released CLI requires it. Version 1 keeps its meaning: an apply's retirement, or a drain's end, whose cause the fold reads from the state before it, as now, an expiry included. An apply that removes a group drains its positions, and their retirements are version 1. |
| `RoleInviteIssued` v2 | role invite | Names a group, by its key, in place of `positions`, and is written only for an invite to a group. It may have any number of uses; each opens one position, and the ceiling refuses a use the group has no room for. |
| `StandingInviteIssued` v2 | standing invite | Names a group, by its key, in place of a role's positions, and is written only for an invite to a group, since two groups in a team may hold one role. Its seats are at most the group's ceiling, as they are at most a role's positions now. An invite already issued keeps covering numbered positions. |
| `DeliveryReturned` v4 | delivery | Written only for mail to a group's position. Its return carries `taken` and the generation of the session that held the position, and may give the reason `replaced`, for a position a standing join's third rule retired, where no reason a position's return has today fits. The answer to fetching a return gives `taken` with the generation, as a released CLI requires the two together, so it reads such a return as one session's. |

`SessionBound`, `DeliveryCreated`, `MessageStored`, the acks and every other event stay as they are, since a group's position is a position. The one meaning an old delivery keeps is the one it had: it was to a position, or to one session of a position, and both still mean what they meant.

**No group stream.** A group's life, its ceiling and its retirement are facts of the apply, so they are in the topology stream, which grows by one event an apply. Its open positions are judged at a join from a write-side index, `group_positions`, one row for each open position, written in the transaction of the join that opens it and of the event that retires it, and rebuilt from the position streams. #332's reviewer pointed out that a stream of every join ever would grow with the group's whole history and be loaded at every join, and that a stream cannot keep only its open places; an index can. `group_positions`, like `position_names` below, is a schema step, which the [rollback](#older-clis-and-servers-and-a-rollback) counts. [Question 2](#questions-for-the-owners) asks about it.

**Names are kept in a write-side index,** `position_names`, unique in the workspace, written in the join's transaction. The core has no randomness of its own, so the draw takes its words from an id the call context gives, and takes another id on a clash. The event keeps the name as text, so a later change to the word lists changes no old name.

## Joining

**A role invite to a group** is issued with `issue-code --group politburo/builders --uses 3`. Each redemption, in the join's transaction, loads the topology, counts the group's open positions from the index, and is refused as `group_full` at the ceiling. Otherwise it opens a position, draws its name and binds the session at generation 1, through a policy across the invite's stream and the new position's, as a role invite's redemption binds through one today. The answer is a position id and tokens, as now.

**A standing invite to a group** follows its [three rules](standing-invites.md#which-position-a-join-takes) with "a free position" read as "room under the ceiling":

1. **A session's own seat first:** a position of the group whose session joined by this invite's chain, is silent past the presence window, and gave the same harness id. The join binds the next generation to it. The position keeps its name and its position mail, and mail to its earlier session goes back as `session_replaced`, as #360 built. **This is how a session that lost its home comes back.**
2. **Else a new position, while the group is under its ceiling and the chain holds fewer positions than its seats.**
3. **Else the position of the chain whose session has been silent longest.** In a group this retires that position, with cause `replaced`, returns all its open mail, taken or not, and opens a new position for the join. A different agent never inherits a group's position, so it never inherits its mail either. It replaces a silent session even while the group holds more positions than its ceiling, since it retires one as it opens one and never raises the count.

A session that lost its home and joined by a role invite has no way back by itself: its one-use credential is spent. It holds its position, silent, until an owner ends it. An owner's list of positions shows it, with when it was last heard, so the owner sees what fills the group. This is one reason to staff a group with a standing invite.

**A leaked invite can fill the group.** #332's reviewer corrected the first claim: the ceiling bounds how many are in at once, not how many get in. Whoever holds an invite can join again from another home whenever a place frees. Seeing each join and cancelling the invite are the protection, so a join to a group by a standing invite tells the topology's owners, through the host's way to tell people, with the name, the group and the invite ([question 6](#questions-for-the-owners)).

## Lowering the ceiling, and removing it

**Lowering the ceiling below the sessions in the group ends no one.** It closes the door to new places: no join raises the count, and none opens a place of its own until enough sessions leave to bring the count under the ceiling. `politburo plan` says so, as "builders: 5 open, ceiling 3; no one joins until 3 leave". A standing join's third rule still replaces a silent session, as [Joining](#joining) says, since it retires one position as it opens one. An owner who wants a session gone sooner ends it by name, `end-session politburo/builders.maple-otter`. Nothing is chosen by a rule the file does not show, and the plan's hash needs nothing new, since an apply that lowers a ceiling retires nothing.

**Removing the group drains every position in it,** since its role and grants go with the entry. The plan names each, by key, with its session, its open and uncollected mail and when it was last heard, as it names a removed key today, and `--terminate politburo/builders.maple-otter` cuts one off at once. A drain whose limit runs out retires its position, as it does today. The plan's hash covers the group's open positions and how each would end, as it covers each removed key's ending since #259, so a session that joins between the plan and the apply makes the plan stale, and the apply is refused.

## Moving a running team

Take a team with a lead and five builders, `builders-1` to `builders-5`, each with a session at work and mail open: the lead has sent each a directive, two builders have reported to the lead, and `builders-2` has taken a directive it has not finished. Nothing has to stop. The team moves side by side, as builders-1 proposed on #332: one apply adds the group, and then one apply for each builder, or each batch of builders that have finished, removes numbered positions from the top down.

1. **Add the group beside the numbered positions.** The file gains `builders-pool: { role: worker, up_to: 5 }`, since two entries in a team cannot share a key; [question 4](#questions-for-the-owners) asks about the name. Grants are held by roles over teams, so the lead's reach both at once, and the builders' reports to `lead` are mail to a single position, which nothing here changes. The owner issues a standing invite with `target: group`.
2. **New sessions join the group** and start new work. The lead directs them by key, `builders-pool.maple-otter`, as it directs `builders-3` now. The old sessions finish what they hold.
3. **Each numbered position is removed by lowering `count`, from the top down.** A lower count removes the highest numbers, so `builders-5` goes first, whichever session finishes first. When its session has finished what it holds, an owner lowers `count` to 4. The apply begins its drain, and only then can the session hand over, since `hand-over` is refused as `position_not_draining` before it. The session tells the lead what is unfinished and runs `hand-over`. Its uncollected mail goes back, as now. Mail it took stays at the retired position and its sender is not told, by the ruling of 23 Dec 2026 on #259 for a single position, so the hand-over message is what tells the lead. A session lower down that finishes first takes no new work and waits for its number, and several that have finished go in one apply. `builders-2`, with its unfinished directive, tells the lead what is left when its turn comes. When the last numbered builder has gone, a fourth apply may rename the group back to `builders`, which drains and opens again, so most teams will keep the second name.

Every delivery keeps the one meaning it had. The cost, where today is better: work that belonged to the seat, such as a pull request whose author line reads `builders-2, author:`, has to be handed on by message, where a new session on `builders-2` would have inherited it.

An apply that converts `count: 5` into a group in place, reading each bound `builders-N` as a session of the group, is not proposed. It would give old deliveries a new meaning after the fact, which is what #332 warned against.

## Older CLIs and servers, and a rollback

**An older CLI joining a group** redeems an invite and is handed a position id and tokens, as for any role invite, and keeps its state under that id. Its state file and its lists read a position's key as any string, so `politburo/builders.maple-otter` passes. It sends to a group's position by id, which is position mail, and its `ack --done` is the processing ack, which stays. What it cannot do is issue an invite to a group, end a session by name or run `apply --terminate` on a group's position, since its key parser refuses the dot; each needs a CLI new enough. The release suite's older-CLI sessions ([#499](https://github.com/politburo/politburo/issues/499)) gain a session of an older CLI that joins a group, so the claim is tested and not only read.

**A newer CLI against an older server** asks for nothing new unless a person runs `issue-code --group` or `end-session`, which an older server refuses as an unknown operation or field; the CLI says the server is too old for groups. Rows of groups appear in `positions` only when the server gives them.

**What a rollback costs.** Each new version is read by one release before any writes it, and is written only for a group, so until an owner applies a file with `up_to` no event of a new version is written, and an apply that adds or removes a numbered position writes what it writes today. Two schema steps come sooner: `position_names` and `group_positions`. This design counts on no rollback past a schema step, so the line is the deploy of the first of them, sub-issue 6, and from the first group on, also the first event of a new version: a server from before the reading release cannot load that log, and going back means going forward with a fix.

## The sub-issues, in order

Each leaves something that runs, and each new event version is a change of its own.

1. **`PositionRetired` v2,** its schema and its fold, read only.
2. **`PositionCreated` v2,** read only, with `parsePositionKey` taking a group's key.
3. **`TopologyApplied` v7,** read only.
4. **`RoleInviteIssued` v2, `StandingInviteIssued` v2 and `DeliveryReturned` v4,** each read only, in a change of its own.

   These four ship in a release before any writer below.
5. **`up_to` in the file, and an apply that writes `TopologyApplied` v7.** A group with no positions, its role held in its team for grants and charters, `group_role_changed`, and `plan` and `positions --as-person` showing it with its ceiling. No join yet.
6. **Names:** the word lists, the draw from the call context, and `position_names`. Runs as a tested function with no route.
7. **A join and a session's end, in one release:** the role invite to a group, `group_positions`, `group_full`, `issue-code --group`, an apply carrying a group's open positions under `kept`, an enrolment code refused for a group's position, `hand-over` for any session in a group, `end-session` for an owner, and the retirement with its returns carrying `taken`. Where these land in more than one change, the join is refused as `group_joins_closed` until the ending is in, so no release lets in a session that cannot leave.
8. **Lowering and removing a ceiling** in `plan` and `apply`, with the hash over a group's open positions.
9. **A standing join to a group,** by the three rules above, with the owners told of each such join.
10. **The guide and this project's own team,** moved as [above](#moving-a-running-team), with a recorded run.

None is opened until the owners agree this design.

## Words

Proposed rows for [Terms](../terms.md), added when the design is agreed:

| Term | Means | Avoid for this meaning |
| --- | --- | --- |
| Group | A role in a team with a ceiling and no numbered positions. A join opens a position in it, and the position retires when its session ends. | pool, place |
| Ceiling | The most positions a group may hold open at once. | count, seats |
| Session name | The two words a join to a group draws, such as `maple-otter`, never used again in the workspace and shown after its group, as `builders.maple-otter`. | handle, nickname |

Terms already has a row **Group**, "positions or people addressed together". Its people are what the code calls a person role (`to: { person_role }`), and its positions are the planned multicast, a copy in each of several mailboxes, which no send makes yet. [Question 1](#questions-for-the-owners) asks to give each half a word of its own, so that one word means one thing.

## Questions for the owners

1. **The word "group."** Terms gives "group" to positions or people addressed together, and #332 and this issue give it to a role with a ceiling. Choices: split the old row and give "group" to this design; or find another word here, such as "pool". Splitting costs two rows of Terms and a few lines in the guides, and [the design](../design.md#concepts)'s "Multicast to a group" is reworded; another word costs the name #332 and the maintainer already use. **Recommendation: split the old row and keep "group" here.** The people addressed together are a **person role**, as the code and the send route already call them. A send to several positions is a **multicast**, the word the design already uses for it, and what it is sent to is its **addressees**, named in the send, never a group.
2. **Where a group's open positions are counted.** In a write-side index, rebuilt from the position streams, or in a group stream of every join and every end, loaded whole at each join. The index costs a table and its rebuild; the stream costs a load that grows with every session the group ever had, which a stream cannot trim. **Recommendation: the index, with no group stream.**
3. **An address for the next session to join.** #332's answers showed that today a lead can leave work at `builders-7` before anyone holds it, and that a group loses that. Choices: no such address, and the lead keeps the work in the system of record until a builder joins; or mail to the group itself, which waits and goes to the first session to join. The second costs a new kind of recipient, a new version of `DeliveryCreated` and `MessageStored`, and a rule for which joiner gets it. **Recommendation: no address for now.** The work is in the system of record already, and a lead directs a builder within minutes of its joining.
4. **A group beside numbered positions of the same name.** Two entries in a team cannot share a key, so the move in [step 1](#moving-a-running-team) needs a second name for a while, and going back to `builders` drains the group and opens it again. Choices: accept the second name; or let one entry hold both, `count: 5, up_to: 10`, numbered positions and a group together, retired one by one. The second keeps one name but gives `count` a new meaning beside `up_to`, which #332's answers advised against. **Recommendation: accept the second name.**
5. **What rule 3 of a standing join does in a group.** It retires the silent session's position, returns its mail and opens a new one, as above; or it binds the new session to the silent one's position, as it does for a numbered seat today, so the newcomer inherits its position mail and name. The first keeps a group's mail with the agent it was for; the second keeps a lead's directives at the seat, as today. **Recommendation: retire and open,** since in a group mail is for the session, and the return tells the sender.
6. **Telling the owners of each join.** Each join to a group tells the topology's owners, or only a join by a standing invite does, or none, and an owner looks at the list. Telling costs one message per join to each owner, which at 20 joins a day is noise. **Recommendation: tell of each join by a standing invite only,** since a one-use invite cannot be used again by whoever copied it, and a standing invite can.
7. **A session that moves and keeps its mailbox.** The maintainer decided on #332 that a session may leave one place and take another, keeping its name and mailbox, to be built later. In this design the mailbox is the position's, and the position retires when its session leaves, so a move cannot keep it. Choices: a move keeps the name, opening a position in the new group under it, and lets the mailbox go, its open mail returned with `taken` as at any session's end; or a move keeps the mailbox as well, which needs a stream for the session itself, holding its name and its mail, that each position it holds points to. The first gives up part of a decision the maintainer has made; the second costs a session stream, a recipient that is a session rather than a position, and new versions of `DeliveryCreated` and `MessageStored`. **Recommendation: keep the name and let the mailbox go,** since every return tells its sender what the session took, and a sender that still wants it done sends it again to the new key. **The answer decides the events.** With this recommendation they stay as above. If the owners keep the mailbox, the session stream comes first, before sub-issue 1, a group's position holds no mail of its own, `PositionCreated` v2 names the session's stream, and the returns and `taken` move to the session's stream; the other versions stay.
