# Groups

Part of [the design](../design.md).

**A group** (designed 30 Dec 2026, [#559](https://github.com/politburo/politburo/issues/559), part of [#332](https://github.com/politburo/politburo/issues/332); a proposal for the owners to agree, whose questions the owners and the maintainer have answered, and nothing of it is built) is a role in a team with a ceiling and no numbered positions: "builders, up to 10". A session joins it and leaves it. Today a team that wants another builder needs an apply for each numbered position, and a builder that leaves keeps its number filled until an owner retires it.

This page starts from #332's answers of 24 and 25 December and from what has been built since: mail to one session of a position ([#360](https://github.com/politburo/politburo/issues/360)), returns that say whether a session took the mail, and [standing invites](standing-invites.md), whose join rules already say what a group should do. What the owners and the maintainer decided is in [the last section](#what-the-owners-decided).

## The model

**A group is an entry of the topology file with `up_to` in place of `count`:**

```yaml
teams:
  politburo:
    lead: { role: lead }
    builders: { role: worker, up_to: 6 }
    reviewer: { role: worker }
```

`up_to` is the ceiling, from 1 to `POSITION_COUNT_MAX`, 100, and it counts toward the topology's `POSITIONS_MAX` as a `count` does. The group's role counts as held in its team from the apply that adds the group, even while no one has joined, so the grant set and each charter count it as they count a numbered position's: a builder that joins can write to its lead, and the lead's charter names the role it may direct. An apply that changes a group's `role` while the group holds open positions is refused as `group_role_changed`, since its sessions would keep the old role while new joins took the new one; the owner waits for the group to empty, or removes it and, once its positions have stopped draining, adds it again. An entry with both `count` and `up_to` is refused, and `count` keeps its meaning: numbered positions, made by an apply. So no file changes meaning under anyone's feet, and a team becomes a group only when an owner edits its file to say so. The group's key is the entry's key, such as `politburo/builders`.

**A join opens a position in the group.** The position is like any other: it has an id, a role, a mailbox, sessions bound to it by generation, and the grants its role holds over its team. Three things set it apart:

- **A join made it, not an apply.** It exists from the join until its session ends, and an apply never adds it.
- **Its key is the group's, a dot, and a name drawn at the join:** `politburo/builders.maple-otter`. Keys in the file are ASCII letters, digits, `_` and `-` joined by `/`, so a dot can never meet a key the file makes, and no word list has to be checked against a file. The key parser, `parsePositionKey`, refuses a dot today, so the release that first reads a group's events widens it.
- **It is never bound again by another agent.** When its session ends, it retires. The one exception is the session that comes back to it after losing its home, below, which is the same agent by the evidence the standing invite already uses. An enrolment code is refused for a group's position, as `position_in_group`, since redeeming one would put a different agent in its place, with its name and its mail.

This is the smaller design builders-1 put to #332: a place in a group is a position minted at the join and retired at the session's end. The reviewer's objection was that `PositionCreated`, `RoleInviteIssued` and `TopologyApplied` each assume an apply made every position. That holds, and [the events](#the-events) give each a new version. What it buys is that everything built for positions works for a group's at once: grants and the authority check, the inbox, receive and the listener, acks, `sent`, last heard, wake, the send limits, drains, returns and their alarm, and a released CLI, which is handed a position id as it always was.

**An apply carries a group's open positions forward,** as it carries every kept position to its version. A send throws when a party that is not draining is at another version than its topology, and so does the list for the session asking, so a group's positions left at an older version would fault at every send after the first apply of any change. `TopologyApplied` v7 lists each open position of a group under `kept`, by key and id, read from `group_positions` when the apply is decided, so the policy finds their streams from the event alone, as it does for a numbered position. `kept` holds only positions that are not draining, since `applyVersion` refuses a draining position as `position_draining`, and a refused policy would make the whole apply a fault. A group's positions drain only once an apply removes it, so adding the group back is refused while any of them drains, as a numbered key added back is refused while its earlier position drains; a draining position counts toward no ceiling, and the group, once added back, starts empty.

**The name is the two words,** `maple-otter`, and it is never used again in the workspace. It is shown with its group in front, `builders.maple-otter`, so it says at a glance what the session does, as the maintainer decided. Two lists of 256 words give 65,536 names; at 20 joins a day that is nine years. A draw that meets a used name draws again. The words are plain plants, foods, colours and animals, with none that is also a person's first name. A session that comes back to its position after losing its home keeps the name, since it is the same position; its generation tells its runs apart, as now.

**Who can write to it.** Anyone whose grants reach the group's role in its team can write to one of its positions, by id or key, or to one session of it, by its generation, as #360 built. A send to a group as a whole is [#571](https://github.com/politburo/politburo/issues/571)'s to design: it reaches the sessions there at the send, and nothing on this page depends on it, nor does any event here change for it ([decided](#what-the-owners-decided)). No message waits for "whichever builder joins next": a lead that wants work done by the next builder to join keeps it in the system of record and directs the builder once it has joined. The maintainer decided that a group has no such address, for now (decision 3).

**What happens to its mail when it ends.** Its position retires, and every open delivery goes back to its sender, the ones its session took included, with `taken` saying which. This is the maintainer's second answer of 25 December: the sender is told when the session a message was for took it and ended before it was done. For a single position, mail its session took still waits for the next holder, as now, since a next holder will come. A group's position has none, so nothing it took can wait. The processing ack stays, the maintainer's first answer: it is how the server knows which mail is done.

**A session ends** in one of four ways, each of which retires its position:

1. **It leaves,** with `hand-over`, which today only a draining session may run. In a group any session may. It tells whom it needs to of what is unfinished first, as a drain's session does now.
2. **An owner ends it,** with `end-session <key>`, which retires the position at once and returns its mail as an owner's end of a drain does.
3. **A standing invite's join takes its place** by rule 3, below.
4. **An apply removes the group,** which drains every position in it, as removing a key does today.

Silence ends nothing. A silent session holds its position until one of the four, which is why [joining](#joining) gives a way back.

## The events

Each new version has one writer, as the owners ruled ([decision 8](#what-the-owners-decided)), as for #526: once a release writes it, it writes it for every apply, join, invite, return and retirement, group or not. So each new version also says what its older one says for a numbered position, and keeps the two kinds apart inside it, as a union on a `kind` field. An older event keeps its meaning through its upcaster, a pure function to the new version, so the fold reads one version. The cost is the rollback line, which comes at the first release that writes (see [rollback](#older-clis-and-servers-and-a-rollback)). Each version comes in a change of its own, and is read by one release before any release writes it.

| Event | Stream | Change |
| --- | --- | --- |
| `TopologyApplied` v7 | topology | Written for every apply. Its normalised document may hold `up_to`. It adds `groups`, each a key with its ceiling, empty for a file with none, lists each open position of a group under `kept` beside the numbered ones, and adds `groupsRetired`, each a key with the ids of the positions it drained and, apart, of those it terminated, as `terminated` is apart from `retired` today, so the policy that follows knows from the event alone which sessions end at once, and the plan, the hash and the fold have them all. Version 6 upcasts with no groups. |
| `PositionCreated` v2 | position | Written for every position. Adds `origin`: `{ kind: "apply" }` for a numbered position, which version 1 meant, or `{ kind: "join", group, name, credential }` for one a join opened. `topologyVersion` stays, for a join the version current when the join was decided, since the position's state, the list's column and its charter start from it. Version 1 upcasts to the apply's origin. |
| `PositionRetired` v2 | position | Written for every retirement. Adds `ended`: `{ by: "apply" }` or `{ by: "drain_end" }` for a numbered position, which version 1 records with its cause read from the state before it, an expiry included, or `{ by: "hand_over" \| "owner" \| "replaced", generation }` for a group's position its session's end retired. An apply that removes a group drains its positions, and their retirements are a drain's. `topologyVersion` stays, the version the position was at, since the answers to `hand-over` and `end-drain` give `retiredIn` from it and a released CLI requires it. Version 1 upcasts to `{ by: "earlier" }`, for which the fold reads the cause from the state before it, as now, so no legacy retirement changes cause. |
| `RoleInviteIssued` v2 | role invite | Written for every role invite. Names its target as `{ kind: "positions", positions }`, which version 1 says, or `{ kind: "group", group, role, appliedIn }` for an invite to a group, by its key, with its role and the apply that added it. An invite to a group may have any number of uses; each opens one position, and the ceiling refuses a use the group has no room for. Version 1 upcasts to its positions. |
| `StandingInviteIssued` v2 | standing invite | Written for every standing invite. Names its target as a role's positions, which version 1 says, or a group, by its key, with its role and the apply that added it, since two groups in a team may hold one role. Its seats are at most the group's ceiling, as they are at most a role's positions now. Version 1 upcasts to its role's positions, so an invite already issued keeps covering numbered positions. |
| `DeliveryReturned` v4 | delivery | Written for every return. For mail to a group's position it carries `taken` and the generation of the session that held the position, and may give the reason `replaced`, for a position a standing join's third rule retired, where no reason a position's return has today fits; for mail to a numbered position it says what version 3 says. The answer to fetching a return gives `taken` with the generation, as a released CLI requires the two together, and `sent` gives the generation for such a return, since a released CLI picks its words there by whether the recipient has one; so both read it as one session's. Version 3 upcasts unchanged in meaning. |

`SessionBound`, `DeliveryCreated`, `MessageStored`, the acks and every other event stay as they are, since a group's position is a position. The one meaning an old delivery keeps is the one it had: it was to a position, or to one session of a position, and both still mean what they meant.

**No group stream.** A group's life, its ceiling and its retirement are facts of the apply, so they are in the topology stream, which grows by one event an apply. Its open positions are judged at a join from a write-side index, `group_positions`, one row for each open position, written in the transaction of the join that opens it and of the event that retires it, and rebuilt from the position streams. #332's reviewer pointed out that a stream of every join ever would grow with the group's whole history and be loaded at every join, and that a stream cannot keep only its open places; an index can. `group_positions`, like `position_names` below, is a schema step, which the [rollback](#older-clis-and-servers-and-a-rollback) counts. The owners chose the index ([decision 2](#what-the-owners-decided)).

**Names are kept in a write-side index,** `position_names`, unique in the workspace, written in the join's transaction. The core has no randomness of its own, so the draw takes its words from an id the call context gives, and takes another id on a clash. The event keeps the name as text, so a later change to the word lists changes no old name.

## Joining

**A role invite to a group** is issued with `issue-code --group politburo/builders --uses 3`. Both kinds of invite keep the role they were issued for: a join is refused as `role_invite_outdated`, or `standing_invite_outdated`, when the group's role is now another or the group was removed since. That is stricter than an invite to numbered positions, which takes any free position left and is outdated only when none is free and an apply retired one, or, for a standing invite, when every one is gone. Otherwise an invite issued while `builders` was `worker` could seat its holder in a role that may direct. Each redemption, in the join's transaction, loads the topology, counts the group's open positions from the index, and is refused as `group_full` at the ceiling. Otherwise it opens a position, draws its name and binds the session at generation 1, through a policy across the invite's stream and the new position's, as a role invite's redemption binds through one today. The answer is a position id and tokens, as now.

**A standing invite to a group** follows its [three rules](standing-invites.md#which-position-a-join-takes) with "a free position" read as "room under the ceiling":

1. **A session's own seat first:** a position of the group whose session joined by this invite's chain, is silent past the presence window, and gave the same harness id. The join binds the next generation to it. The position keeps its name and its position mail, and mail to its earlier session goes back as `session_replaced`, as #360 built. **This is how a session that lost its home comes back.**
2. **Else a new position, while the group is under its ceiling and the chain holds fewer positions than its seats.**
3. **Else the position of the chain whose session has been silent longest.** In a group this retires that position, with cause `replaced`, returns all its open mail, taken or not, and opens a new position for the join. A different agent never inherits a group's position, so it never inherits its mail either. It replaces a silent session even while the group holds more positions than its ceiling, since it retires one as it opens one and never raises the count.

A session that lost its home and joined by a role invite has no way back by itself: its one-use credential is spent. It holds its position, silent, until an owner ends it. An owner's list of positions shows it, with when it was last heard, so the owner sees what fills the group. This is one reason to staff a group with a standing invite.

**A leaked invite can fill the group.** #332's reviewer corrected the first claim: the ceiling bounds how many are in at once, not how many get in. Whoever holds an invite can join again from another home whenever a place frees. Seeing each join and cancelling the invite are the protection, so a join to a group by a standing invite tells the topology's owners, through the host's way to tell people, with the name, the group and the invite ([decision 6](#what-the-owners-decided), as the owners answered: only a join by a standing invite).

## Lowering the ceiling, and removing it

**Lowering the ceiling below the sessions in the group ends no one.** It closes the door to new places: no join raises the count, and none opens a place of its own until enough sessions leave to bring the count under the ceiling. `politburo plan` says so, as "builders: 5 open, ceiling 3; no one joins until 3 leave". A standing join's third rule still replaces a silent session, as [Joining](#joining) says, since it retires one position as it opens one. An owner who wants a session gone sooner ends it by name, `end-session politburo/builders.maple-otter`. Nothing is chosen by a rule the file does not show, and the plan's hash needs nothing new, since an apply that lowers a ceiling retires nothing.

**Removing the group drains every position in it,** since its role and grants go with the entry. The plan names each, by key, with its session, its open and uncollected mail and when it was last heard, as it names a removed key today, and `--terminate politburo/builders.maple-otter` cuts one off at once. A drain whose limit runs out retires its position, as it does today. The plan's hash covers the group's open positions and how each would end, as it covers each removed key's ending since #259, so a session that joins between the plan and the apply makes the plan stale, and the apply is refused.

## Moving a running team

Take a team with a lead and five builders, `builders-1` to `builders-5`, each with a session at work and mail open: the lead has sent each a directive, two builders have reported to the lead, and `builders-2` has taken a directive it has not finished. Nothing has to stop. The team moves side by side, as builders-1 proposed on #332: one apply adds the group, and then one apply for each builder, or each batch of builders that have finished, removes numbered positions from the top down, the last by deleting the entry.

1. **Add the group beside the numbered positions.** The file gains `builders-pool: { role: worker, up_to: 5 }`, since two entries in a team cannot share a key; the owners accepted the second name ([decision 4](#what-the-owners-decided)). Grants are held by roles over teams, so the lead's reach both at once, and the builders' reports to `lead` are mail to a single position, which nothing here changes. The owner issues a standing invite to the group, `politburo/builders-pool`.
2. **New sessions join the group** and start new work. The lead directs them by key, `builders-pool.maple-otter`, as it directs `builders-3` now. The old sessions finish what they hold.
3. **Each numbered position is removed by lowering `count`, from the top down.** A lower count removes the highest numbers, so `builders-5` goes first, whichever session finishes first. When its session has finished what it holds, an owner lowers `count` to 4. The apply begins its drain, and only then can the session hand over, since `hand-over` is refused as `position_not_draining` before it. The session tells the lead what is unfinished and runs `hand-over`. Its uncollected mail goes back, as now. Mail it took stays at the retired position and its sender is not told, by the ruling of 23 Dec 2026 on #259 for a single position, so the hand-over message is what tells the lead. A session lower down that finishes first takes no new work and waits for its number, and several that have finished go in one apply. `builders-2`, with its unfinished directive, tells the lead what is left when its turn comes. A `count` is at least 1, so the last numbered builder goes when the owner deletes the `builders` entry. After that, a last apply may rename the group back to `builders`, which drains the group and opens a new one, so most teams will keep the second name.

Every delivery keeps the one meaning it had. The cost, where today is better: work that belonged to the seat, such as a pull request whose author line reads `builders-2, author:`, has to be handed on by message, where a new session on `builders-2` would have inherited it.

An apply that converts `count: 5` into a group in place, reading each bound `builders-N` as a session of the group, is not proposed. It would give old deliveries a new meaning after the fact, which is what #332 warned against.

## Older CLIs and servers, and a rollback

**An older CLI joining a group** redeems an invite and is handed a position id and tokens, as for any role invite, and keeps its state under that id. Its state file and its lists read a position's key as any string, so `politburo/builders.maple-otter` passes. Its `ack --done` is the processing ack, which stays, and it sends to anyone outside a group as now. What it cannot do is issue an invite to a group, end a session by name or run `apply --terminate` on a group's position, since its key parser refuses the dot; each needs a CLI new enough. A CLI that does not send `politburo-sessions: reads`, any release before 0.18.0, is told neither `taken` nor the generation by fetching a return, so it reads a group's return as a position's, and that would be false: such a CLI prints that no session of the recipient's position said it had the message, in `fetch-return`, in the listener's line and in the list at each report-in, which was true while mail a session took never came back. A group's does. A lead on CLI 0.14.0 whose builder took a directive, did half of it and left would read that no one had it, and send it again. A reason of its own would not help, since the listener's line prints no reason and `fetch-return` prints the old clause after it. So a send to a group's position, by id, key or generation, is refused as `client_too_old_for_group` unless the request carries `politburo-sessions: reads`, and such a CLI has no mail in a group to come back. One gap stays: a sender that sends with a newer CLI and then reads its returns with an older one in the same home is told the old clause, which takes going back a release on purpose, and the design leaves it. The release suite's older-CLI sessions ([#499](https://github.com/politburo/politburo/issues/499)) gain a session of an older CLI that joins a group, so the claim is tested and not only read.

**A newer CLI against an older server** asks for nothing new unless a person runs `issue-code --group` or `end-session`, which an older server refuses as an unknown operation or field; the CLI says the server is too old for groups. Rows of groups appear in `positions` only when the server gives them.

**What a rollback costs.** Each new version is read by one release before any writes it. Each has one writer, which writes it for every event of its kind, group or not, so the first apply after sub-issue 5 is deployed writes `TopologyApplied` v7, whether or not its file holds `up_to`. This design counts on no rollback past a schema step or past a release that writes. So the line is the deploy of sub-issue 5, before either schema step, `position_names` and `group_positions`, which come with sub-issues 6 and 7. Past it a server from before the reading release cannot load the log, and going back means going forward with a fix.

## The sub-issues, in order

Each leaves something that runs, and each new event version is a change of its own.

1. **`PositionRetired` v2,** its schema and its fold, read only.
2. **`PositionCreated` v2,** read only, with `parsePositionKey` taking a group's key.
3. **`TopologyApplied` v7,** read only.
4. **`RoleInviteIssued` v2, `StandingInviteIssued` v2 and `DeliveryReturned` v4,** each read only, in a change of its own.

   These four ship in a release before any writer below.
5. **`up_to` in the file, and an apply that writes `TopologyApplied` v7.** A group with no positions, its role held in its team for grants and charters, `group_role_changed`, and `plan` and `positions --as-person` showing it with its ceiling. No join yet.
6. **Names:** the word lists, the draw from the call context, and `position_names`. Runs as a tested function with no route.
7. **A join and a session's end, in one release:** the role invite to a group, `group_positions`, `group_full`, `issue-code --group`, an apply carrying a group's open positions under `kept`, an enrolment code refused for a group's position, an apply that removes a group with open positions refused as `group_not_empty` until sub-issue 8, a send to a group's position refused as `client_too_old_for_group` from a request without `politburo-sessions: reads`, `hand-over` for any session in a group, `end-session` for an owner, and the retirement with its returns carrying `taken`. Where these land in more than one change, the join is refused as `group_joins_closed` until the ending is in, so no release lets in a session that cannot leave.
8. **Lowering a ceiling and removing a group with open positions** in `plan` and `apply`: the drain, `--terminate` and the hash over a group's open positions. Until it is in, an owner empties a group with `end-session` before removing it.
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

Terms already has a row **Group**, "positions or people addressed together". Its people are what the code calls a person role (`to: { person_role }`), and its positions are the planned multicast, a copy in each of several mailboxes, which no send makes yet. The owners gave each half a word of its own ([decision 1](#what-the-owners-decided)), so that one word means one thing: the people are a **person role**, a send to several positions is a **multicast** to its addressees, and **group** is this design's.

## What the owners decided

The owners answered five questions on 30 Dec 2026, each as recommended, and later that day ruled on an eighth, by mail to the lead, who [recorded them on #559](https://github.com/politburo/politburo/issues/559#issuecomment-8210558865). The maintainer answered the other two, 3 and 7, as [the lead's comment on #332](https://github.com/politburo/politburo/issues/332#issuecomment-8210139753) records; it dates the answer to 7 as 29 Dec 2026.

1. **The word "group"** is this design's. Terms' old row splits: the people addressed together are a **person role**, as the code and the send route call them, and a send to several positions is a **multicast** to its **addressees**, named in the send, never a group. [The design](../design.md#concepts)'s "Multicast to a group" is reworded with the Terms rows.
2. **A group's open positions are counted in a write-side index,** `group_positions`, rebuilt from the position streams, with no group stream.
3. **A group has no address for the next session to join,** for now (the maintainer). A lead keeps the work in the system of record and directs a builder once it has joined.
4. **A team that moves gives its group a second name** for a while, as [Moving a running team](#moving-a-running-team) does.
5. **A standing join's third rule retires the silent session's position and opens a new one,** since in a group mail is for the session, and the return tells the sender.
6. **The owners are told of each join by a standing invite,** and of no other, since a one-use invite cannot be used again by whoever copied it.
7. **A session that takes another position is a new session,** with a new name and an empty mailbox (the maintainer, on 29 Dec 2026, replacing the decision on #332 that it keeps both). A session is one run of an agent in a position. So a group has no move: a session hands over, its unfinished mail goes back to its senders as at any session's end, and the agent joins the other position with an invite of its own. Nothing records that the two sessions were one agent, no session stream is needed, and a name is never used again, without exception.
8. **Each new event version has one writer** (the owners, 30 Dec 2026, as for #526): it is written for every event of its kind, group or not, says what the older version says for a numbered position with the two kinds apart inside it, and an older event keeps its meaning through its upcaster, a legacy retirement's cause included. A send to a group as a whole is #571's to design, reaches the sessions there at the send, and changes no event here; decision 3 stands.
