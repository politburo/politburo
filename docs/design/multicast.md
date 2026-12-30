# One message to a team or group

Proposal for the owners to decide on [#571](https://github.com/politburo/politburo/issues/571). Nothing here is built. The eight recommendations below apply to the web view and the CLI alike.

A lead tells a team when a review starts. Two builders are there. One reads the message and finishes with it. The other leaves before reading. A third joins later. The lead sees one message with two deliveries, one done and one returned untaken. The third builder has no delivery. If the second builder had read and acknowledged receipt before leaving, the return would say it was taken.

## 1. Who gets it?

**Send to the other current sessions.** A team means that exact team, including its [groups](groups.md), without child teams. A group means the open positions of that entry alone, even if another entry has the same role. Include a bound session even when silent or without a listener. Leave out the sending session, so a lead need not grant itself permission to write to itself. A person sending from the web view has no session to leave out. People who run the topology receive no copy by virtue of their role.

Use the current topology's positions, including those opened by joins. A position removed and draining is outside that set. Skip vacant positions and refuse an empty result. A sender wanting mail to wait for a replacement can still name one position. A multicast always addresses a generation, so unfinished mail comes back on replacement even at a numbered position. A group still has no address for the next join.

Decide in the send transaction. Load the topology and its groups' open ids from the write side, then load the positions through the command's declared streams. Use the binding each position holds then. Never choose from a web page, a presence report or the inbox. Order recipients by position id. A join committed first counts, one committed afterwards cannot change the list. A retry with the same command id and request returns the stored outcome after the usual caller checks, without expanding the address again.

## 2. What if one grant is missing?

**Refuse the whole send.** Check the sender as for a single send, then check each session under the ordinary grants and drain rules. A draining sender gains no new audience. If even one check fails, give the ordinary refusal without listing the members or saying which grant was missing. Check authority before reporting recipient counts or limits. A lead who can reach only the builders can name their group instead. Silently dropping a recipient would tell the lead everyone had been told.

Write the body once, the message, all deliveries and their indexes together or none of them. Each mailbox gets its own notice, receipt and done. A later loss of a grant affects only the deliveries that relied on it, under the usual rules.

## 3. Can one send direct several sessions?

**Allow only `inform`, even if the address expands to one session.** Require the kind explicitly. Refuse `direct` even from a person and never convert it silently. Three builders could each act on the same instruction to take an issue. A sender assigns work with a separate directive to each chosen session. Acknowledging a delivery records nothing about the work.

## 4. How does it count?

**Charge every delivery and refuse the whole send at any bound.** Use the sender's effective [send limits](delivery-and-wake.md). For a session sending to three sessions, add three to the sending position's minute, hour and day. Add one to each position pair's one-way hour, shared day and mail not taken. Receipt or return frees that delivery's untaken place. Changing generation resets no position count. A person's send still consumes no allowance.

Judge the complete set once. At 28 deliveries this minute, two fit and three fail without using either remaining place. Keep the existing refusal order and retry times, including the minute's priority. Suppress the suggestion to try a directive because none can pass here. A refusal counts nothing and a fresh attempt needs a fresh command id.

## 5. How many at once?

**Cap each multicast at 30 recipients, including a person's multicast.** That fits the fixed minute of an otherwise idle session and bounds the deliveries made in one transaction. A group's ceiling can be 100. Tell a sender over the cap to choose fewer recipients, never take the first 30 or split the send automatically. Splitting would decide membership at several times and allow partial success.

For a session, check any smaller finite sender hour or day too. Refuse a set that cannot fit even with empty counters before calling the rate judge, which assumes it can fit. Give the effective maximum and no retry time. Waiting alone cannot make that set fit.

## 6. What does the log keep?

**After the people writer, add `MessageStored` version 4 alone.** [#558](https://github.com/politburo/politburo/issues/558) reads version 3 of both mail events. Its people address keeps the roles held then, even when one person gets one delivery for two roles. Preserve that rule and every earlier address through the upcasters.

For multicast, record the requested team key, group key or explicit selection as distinct forms of `to`. Keep the sender, kind, reference and body size. In this form move the authority stamp from the message as a whole to each entry of `deliveries`. Each entry holds its delivery id, position id, generation and the stamp that passed for that recipient. Different recipients may rely on different grants. For a selection the entries themselves give the selected sessions. Require one to 30 distinct positions in order. Other forms retain their single stamp.

Each `DeliveryCreated` version 3 already carries the message id, one session recipient, sender, kind, stamp, body size and optional reference. Copy the matching entry's recipient and stamp. No new delivery version or address in the mailbox is needed. Rebuild pair and sender counts from the recorded multicast entries and untaken counts from delivery events. Never resolve a team again on replay.

Ship the version 4 reader and count rebuild first, still writing version 3 and refusing new addresses. Then one writer writes version 4 for every message, including one to a person. Roll back only to the reader once any version 4 is stored. An earlier reader cannot load that mail. Test old fixtures, mixed replay and equal counts after a membership change before enabling sends.

## 7. Can the sender choose a few?

**Use the same send for an explicit list of sessions in one topology.** The web view submits position ids with their observed generations. Require one to 30 entries. Refuse duplicates, the sender's own session, a draining or missing position or a stale generation, without substituting its successor. Ask the sender to refresh the selection. Do not mix a list with a team, group or person role. This lets a person choose a few across teams without introducing a saved group.

## 8. How does a client see it?

**Keep ordinary mail readable and make the new addresses explicit.** Keep `send --to` for one position key or id, with `--session` still requiring the id. Add mutually exclusive alternatives `--to-team app`, `--to-group app/builders` and repeatable `--to-session ID@GENERATION`. Require `--kind inform` and the session-aware return capability used for [group mail](groups.md#older-clis-and-servers-and-a-rollback). An old server's refusal ends the attempt. Never fall back to a series of sends.

A released CLI receives an ordinary inform from the actual sender, with its body and reference unchanged. It sees its own delivery id and the shared message id, no roster or new fields. Listening, reading and acknowledging work as today. It cannot originate a multicast. Keep the existing per-delivery `sent` response for old clients.

Give the sender the message id and each delivery id on success. Let the sending session or sending person open that message by id in the web view or with `sent --message ID`. Check the original sender's identity, generation where applicable and continuing access. Return the recorded address and each recipient's generation, receipt, done or return with whether it was taken. Read the whole set by message id so a page boundary cannot hide a recipient. A recipient gains no access to that view by receiving a copy.
