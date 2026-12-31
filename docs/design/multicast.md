# One message to a team or group

For [#571](https://github.com/politburo/politburo/issues/571), [the owners’ answers](https://github.com/politburo/politburo/pull/572#issuecomment-8211493702) on 30 Dec 2026 and [the maintainer’s answer](https://github.com/politburo/politburo/pull/572#issuecomment-8211800034) to question 3 settle all eight questions. The [message reader](#6-what-does-the-log-keep) is built. The HTTP boundary and [CLI](#8-how-does-a-client-see-it) accept a team, a group or a selection of sessions. Recipients see how many others got a copy. The sender’s view is still to come.

A lead tells a team when a review starts. Two builders are there. One reads the message and finishes with it. The other leaves before reading. A third joins later. The lead sees one message with two deliveries, one done and one returned untaken. The third builder has no delivery. If the second builder had read and acknowledged receipt before leaving, the return would say it was taken.

## 1. Who gets it?

**Send to the other current sessions.** A team means that exact team, including its [groups](groups.md), without child teams. A group means the open positions of that entry alone, even if another entry has the same role. Include a bound session even when silent or without a listener. Leave out the sending session, so a lead need not grant itself permission to write to itself. A person sending from the web view has no session to leave out. People who run the topology receive no copy by virtue of their role.

Use the current topology's positions, including those opened by joins. A position removed and draining is outside that set. Skip vacant positions and refuse an empty result. A sender wanting mail to wait for a replacement can still name one position. A multicast always addresses a generation, so unfinished mail comes back on replacement even at a numbered position. A group still has no address for the next join.

For a team or group address, the command [declares the positions it reads](../decisions/594-team-reads.md) inside the send transaction. A team uses its numbered positions and open group members. A [group send](../decisions/595-group-send.md) reads only that entry’s open ids from `group_positions`, by topology and group key. The command loads the positions through its declared streams. Use the binding each position holds then. Never infer a binding from a presence report or the inbox. Order recipients by position id. A join committed first counts. One committed afterwards cannot change the list. The web view always submits the explicit list in section 7, even when the person selects everyone. A retry with the same command id and request returns the stored outcome after the usual caller checks, without expanding the address again.

## 2. What if one grant is missing?

**Refuse the whole send.** Check the sender as for a single send, then check each session under the ordinary grants and drain rules. For a directive the sender must hold `direct` over every recipient. Record the authority used for each delivery separately. A draining sender gains no new audience. If even one check fails, give the ordinary refusal without listing the members or saying which grant was missing. Check authority before reporting recipient counts or limits. A lead who can reach only the builders can name their group instead. Silently dropping a recipient would tell the lead everyone had been told.

Write the body once, the message, all deliveries and their indexes together or none of them. Each mailbox gets its own notice, receipt and done. A later loss of a grant affects only the deliveries that relied on it, under the usual rules.

## 3. Can one send direct several sessions?

**Yes.** A lead can tell every builder to push and stop, or to claim an issue and work on it. The sender always names the kind. A client starts with `inform` for several recipients and the web view asks for confirmation before sending a directive to several. The CLI requires `--kind inform` or `--kind direct` for every multicast. The server never infers the kind from the address or the count.

The [standing instructions](../session-kit.md#the-standing-instructions) and the [guide](../your-own.md#7-send-the-first-message) now distinguish instructions for everyone from [work to claim](../decisions/598-claim-work.md). Each session follows instructions for everyone and takes its own assigned work.

> If a directive went to several sessions and does not say which work is yours, claim the work in the system of record before starting. Use an action only one session can win, such as creating a branch with an agreed name only if it does not exist. If another session won, leave that work to it. An issue can have several assignees, so assigning yourself does not secure the claim.

**Accepted risk.** Three sessions may still do the same issue three times. Confirmation and the recipient count reduce that risk. Neither prevents it. Politburo carries mail and topology. An acknowledgement records nothing about who claimed or finished the work.

## 4. How does it count?

**Charge every delivery and refuse the whole send at any bound.** Use the sender's effective [send limits](delivery-and-wake.md). For a session sending to three sessions, add three to the sending position's minute, hour and day. Add one to each position pair's one-way hour, shared day and mail not taken. Receipt or return frees that delivery's untaken place. Changing generation resets no position count. A person's send still consumes no allowance.

A directive counts against all the same bounds. For each pair separately, the pair’s day cannot refuse a directive when the sender may direct the recipient and the recipient cannot direct the sender back. It still counts towards that day. The pair’s hour, mail not taken and all sender bounds still apply. If another pair has no exemption and is at its daily bound, refuse the entire directive. Suggest a directive on a refused inform only when the same set would pass as a directive, including authority at every recipient. Never change the kind on retry.

Judge the complete set once. At 28 deliveries this minute, two fit and three fail without using either remaining place. Keep the existing refusal order and retry times, including the minute's priority. A refusal counts nothing and a fresh attempt needs a fresh command id.

## 5. How many at once?

**Cap each multicast at 30 recipients, including a person's multicast.** That fits the fixed minute of an otherwise idle session and bounds the deliveries made in one transaction. A group's ceiling can be 100. The refusal gives the number selected and the maximum allowed. The web view can show both before sending. Ask the sender to choose fewer recipients. Never take the first 30 or split the send automatically. Splitting would decide membership at several times and allow partial success.

For a session, check any smaller finite sender hour or day too. Refuse a set that cannot fit even with empty counters before calling the rate judge, which assumes it can fit. Give the number selected, the effective maximum and no retry time. Waiting alone cannot make that set fit.

## 6. What does the log keep?

**Multicast changes only `MessageStored`.** Under [the owners’ correction on #297](https://github.com/politburo/politburo/issues/297#issuecomment-8211877313), #571 shares version 4 of that event with collection limits (#297) and with how a person sent (#614). The owners settled the contribution from #297 as an optional `collectBy` time. Neither groups nor collection limits must ship before multicast can introduce the version.

Groups (#559) and #297 alone share `DeliveryReturned` version 4. The latter adds `collection_expired` for mail to a position or a single session, with `taken: false` for a session. Multicast adds no return reason. The [scope ruling](https://github.com/politburo/politburo/issues/297#issuecomment-8211549864) allows a collection limit on mail to one named session and excludes team and group addresses for now. It leaves an explicit list of sessions open. Pending an owners’ ruling, the [reader](../decisions/591-message-reader.md) accepts `collectBy` only on a position or a single session. It rejects the field on a selection, team, group, person role or people address.

[PR #565](https://github.com/politburo/politburo/pull/565) for [#558](https://github.com/politburo/politburo/issues/558) added the reader for version 3 of `MessageStored` and `DeliveryCreated`. Its people address keeps the roles held then, even when one person gets one delivery for two roles. The version 4 upcaster preserves those roles and every earlier address without adding a deadline.

The version 4 reader ([#591](https://github.com/politburo/politburo/issues/591)) accepts three new forms of `to`. A `team` carries its path in `team`, a `group` carries its group key in `group`, and a `selection` carries only its kind. Keep the sender, kind, reference and body size. In this form move the authority stamp from the message as a whole to each entry of `deliveries`. Each entry holds its delivery id, position id, generation and the stamp that passed for that recipient. Different recipients may rely on different grants. For a selection the entries themselves give the selected sessions. The reader requires one to 30 entries with distinct delivery ids in strictly increasing position id order. Each `recipient` is a session. Every stamp must name the same topology, even when the versions differ. Other forms retain their single stamp.

Use the current writer of `DeliveryCreated` for each multicast delivery. Version 4 of that event belongs to #297 alone. Each version from the people writer onward records the message id, one session recipient, sender, kind, stamp, body size and optional reference. Copy the matching entry's recipient and stamp. Multicast needs no version of its own for this event and no new address in the mailbox. The [count rebuild](../decisions/592-multicast-counts.md) reads each recorded entry as one send from the sender to that session's position, so a multicast to three writes the rows of three single sends, and untaken counts still come from delivery events. A team is never resolved again on replay. A query model, `message_others`, keeps each message's number of other recipients, its entries less one. Its table is schema step 28, without a rowid, so a send writes one row more; like every schema step, a workspace opened under it cannot be opened by earlier code, so a rollback past it fails every call until the newer code returns.

A person's message may also record in version 4 how the host verified them, a browser session or a token, in an optional `sentWith`; the reader refuses it on a session's message and in every earlier version, which upcasts without it ([#614](../decisions/614-how-a-person-sent.md)). The message model reads versions 1 to 4. The [version 4 writer](../decisions/593-message-writer.md) keeps the address, single stamp and list of deliveries from version 3 for each earlier address. A person’s message takes `sentWith` from the verified identity. A host that supplies no method leaves the field absent. No request field can set it. Deliveries keep the version 4 writer from [#628](../decisions/628-delivery-writers.md). The writer supplies no collection deadline.

**Rollback after the first version 4 message.** The oldest target must read version 4 including `sentWith` and open the workspace’s schema, even if nobody has sent a multicast. A retry by a person checks the topology on every stamp. Under the [rollback rule](../decisions/591-multicast-rollback.md), a rollback after multicast also requires the [count rebuild](../decisions/592-multicast-counts.md). Each delivery now copies its own entry’s stamp. The [team](../../packages/core/test-support/fixtures/events/MessageStored-v4-team-writer.json), [group](../../packages/core/test-support/fixtures/events/MessageStored-v4-group-writer.json) and [selection](../../packages/core/test-support/fixtures/events/MessageStored-v4-selection-writer.json) writer fixtures reopen with the original recipients.

Separately, delivery creation refuses `collectBy` until #297 can preserve it.

## 7. Can the sender choose a few?

**Use the same send for an explicit list of sessions in one topology.** The web view can show teams below the level open in the tree. It always sends the selected list of position ids with their observed generations, including those from child teams when selected. It never sends a team or group address. A later join cannot add an unseen recipient. Require one to 30 entries. Refuse duplicates, the sender's own session, a draining or missing position or a stale generation, without substituting its successor. For a stale selection, identify every stale id and generation supplied by the sender, without disclosing a replacement. The page refreshes the list and asks the person to confirm again. A grant refusal still names no one. Do not mix a list with a team, group or person role. This lets a person choose a few across teams without introducing a saved group.

For a team, group or selection, post to `/v1/send` with `politburo-sessions: reads` and the usual command id, topology, kind, body and optional reference. Use one of these values for `to`.

```json
{"kind":"team","team":"app/tools"}
```

```json
{"kind":"group","group":"app/builders"}
```

```json
{"kind":"selection","sessions":[{"position":"p-2","generation":3},{"position":"p-7","generation":1}]}
```

A list outside one to 30 entries fails request validation. A repeated position or the sender’s own session gives `message_selection_invalid`. After the grant checks, `message_selection_stale` gives the supplied stale entries in `stale`. An empty team or group gives `message_recipient_unknown`. A set too large to fit even with empty counters gives `message_too_many_recipients` with `selected` and `maximum`. The client must choose fewer recipients. Changing the address, list order or generations needs a new command id.

## 8. How does a client see it?

**The CLI sends one request per audience** ([#596](../decisions/596-recipient-counts.md)). Use `send --to` for one position key or id, with `--session` still requiring the id. Alternatively give `--to-team app` or `--to-group app/builders` once, or `--to-session ID@GENERATION` for each of up to 30 positions. All multicast forms require an explicit `--kind inform` or `--kind direct`. The CLI declares the [session-aware return capability](groups.md#older-clis-and-servers-and-a-rollback). An old server's refusal ends the attempt. There is no fallback to separate sends.

The notice, `inbox` and `read` show “also sent to 2 others” for three deliveries or “also sent to 1 other” for two. The [count](../decisions/592-multicast-counts.md) uses the original entries in the message’s `deliveries` less one. A return or a later join cannot change it. Recipients learn no other names.

The CLI asks for the count with `politburo-multicast: reads`. Report-in, receive, list-unacked and fetch include `otherRecipients` only when requested and positive. The host preserves that choice across a held receive. Without the header the response and notice format stay unchanged. **Known gap.** An older CLI sees an ordinary directive with no indication that others received it. Its session may start work without claiming it. It can still read and acknowledge the delivery. It cannot originate a multicast. Keep the existing per-delivery `sent` response for old clients.

On success the CLI prints the message id followed by each delivery id on its own line. The [original sender](../decisions/597-sender-view.md) can run `sent --message ID` (with `--as-person` for a person). The server checks current access to the topology and the identity that sent the message, including the generation for a session. Receiving a copy gives no access. The CLI shows the recorded address followed by every delivery in its original order, even across a page boundary in `sent`. Each line gives the recipient, generation where recorded and state. A return also says whether receipt was acknowledged. The web view is still to come.

Keep the original generation on screen after the session ends. A completed delivery still says “done with the message”. For an unfinished one show its recorded state until the return is recorded. Then use the same words as `sent` for the recorded reason.

| Reason | What the sender sees |
| --- | --- |
| `session_replaced` | returned: a later session took its position before the session it was sent to was done with it |
| `hand_over` | returned: its position handed over before processing was acked |
| `owner_ended` | returned: an owner or admin of the topology ended its position's drain before processing was acked |
| `drain_expired` | returned: its position's drain ran out of time before processing was acked |

Version 4 of `DeliveryReturned`, shared by #559 and #297 alone, adds a row for [groups](groups.md#joining). When a standing join retires a silent session’s position and opens another, use the words `sent` gains for `replaced`. The new position never receives that mail.

Read whether it was taken from the return record and show it separately, as `fetch-return` does. A return alone says nothing about receipt.
