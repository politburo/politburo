# The web view

A person opens an inbox on a phone, chooses a message and answers it in place. On a larger screen they can keep the team in view while they follow a conversation. The browser uses the same identity and grants as the CLI.

[Package 14](../plan.md#dependency-graph), [#601](https://github.com/politburo/politburo/issues/601). The maintainer chose the views and sign-in on 29 and 30 Dec 2026. The owners [settled inspection and send scope](https://github.com/politburo/politburo/issues/601#issuecomment-8214793878). They also chose one inbox across workspaces. The remaining mechanisms and order are proposals for review. Nothing here adds a browser route yet.

## Opening mail

The [inbox](../decisions/601-one-inbox.md) brings together mail sent to the viewer across every workspace they can use. Label each message with workspace and topology. Offer a filter for either. A wide screen keeps the list beside the selected conversation. Start with no selection and no composer. On a phone, New message opens the tree with focus on Find. Show only metadata for an unchosen incoming delivery, including in a conversation. Reveal its body after handover. On a phone, choosing a row opens the conversation and Back restores the list, its focus and its scroll position. A tablet shows two panes when both fit at the chosen text size. Resizing never chooses a row.

Use different backgrounds for mail from me, to me and between other parties. Put my messages on the right and mark incoming ones “→ you”. Keep directives and a named session’s generation visible. Put routine details such as role, time and kind behind an accessible disclosure. A receipt says someone acknowledged the mail. “Done with the message” says nothing about the work.

**Only choosing an incoming delivery acknowledges receipt.** Make that action a labelled form button. A preview, a GET, restoring history, prefetch and a live update are all reads without a handover or ack. The POST checks the caller and that delivery, fetches it by the ordinary handover path and asks for receipt only on success. Use a stable command id on retry. Redirect to a read-only GET. If receipt failed, say so and offer retry. A separate action marks the message done. Neither opening a conversation nor answering acknowledges its other messages.

## One inbox across workspaces

The [owners chose one inbox](https://github.com/politburo/politburo/pull/603#issuecomment-8214828628) because an escalation can arrive in a workspace the person has closed. The host combines answers only for the current page. No workspace calls another. The directory stores no message, listing, unread count or copy of a workspace's projection.

**Finding the workspaces.** The directory knows makers and workspaces touched by changes to roles. Neither proves membership. Add a routing hint keyed by immutable person id and workspace, with the topology ids in which the person holds any role. A maker needs a role too. Seed existing memberships from role bindings during the upgrade. Each workspace enumerates its own active bindings and reports only membership and a revision. This is maintenance, never a scan on opening an inbox. Until backfill finishes, label the known workspaces and show “Inbox coverage incomplete”.

Coordinate changes through the host. Before a bind, unbind, first apply, takeover or removal can affect membership, mark the affected routes pending in the directory. Where the affected people are not yet known, fence the workspace for the change. Do not start a change that cannot set its fence. After commit or refusal, refresh membership from current bindings and clear only that change's marker. Track overlapping changes separately and reject older revisions. Closing a workspace or removing a person disables routing immediately. A retry or interrupted change leaves a pending marker for reconciliation from the workspace. Never infer membership from an attempted command.

Ask for mail only for a current positive hint. Skip absent and pending routes. Mark the result partial while a known route is pending, without naming workspaces the person has never been entitled to see. A stale positive hint confers no access. The workspace checks the caller and current role before querying mail. On refusal discard the result, invalidate the hint and repair it out of band. A missing hint cannot reveal mail. Reconcile changes after interruption and compare the index with a full bindings rebuild in tests. The first slice can use the bootstrapped list with explicit coverage while this repair path lands.

**Cost and failures.** One directory lookup supplies the authorised candidates. With N eligible workspaces, an unfiltered first page costs up to N inbox reads and may wake N sleeping objects. Start at most four at a time, with a two-second timeout per read and a five-second page budget. A filter restricts fan-out before any workspace call. Show results as available. Name each known accessible workspace that timed out or could not start, offer Retry and never claim an empty inbox while any answer is missing.

Merge newest first by recorded time with workspace id and local sequence as tie breakers. Each workspace supplies its own ordered page and continuation. Retain a cursor only through the rows actually displayed from that workspace. A slow workspace keeps its original cursor. Retry it and merge before advancing past a partial page. Keep this state in a signed, viewer-bound page token, never a shared store. Recheck access on every page. Test equal times in two workspaces, a lost answer and an unbind between pages.

For live mail, attach at most one subscription per visible workspace per tab, with the same concurrency bound. Opening the combined inbox adds up to N subscription requests. Quiet tabs make no repeated requests. Refresh only the workspace that signalled. A directory membership change invalidates the scope through a separate directory subscription. On reconnect compare the list again. A filtered workspace view needs only its own subscription plus the directory's. Measure cold opens and idle cost with one, four and twelve sleeping workspaces.

## Finding the team

Open the workspace, a topology, a team, a group or a position in the tree. Each opens its own conversation. Use **With me** for exchanges involving the viewer, **Between sessions** for permitted observation and **Everything** for their union, with each message once. A parent view can include child teams. Show the scope and let the reader narrow it. Keep send selection separate from this filter.

At a position start with **With me**. Hide **Between sessions** and its counts where inspection is unavailable. In **Everything**, sort by latest message. Show each personal message separately. Fold inspected exchanges by reference within the topology, falling back to the pair of endpoints and UTC day. Filter for access before grouping. Give the sender and recipient the full first line, then time, count, exception and the first line of permitted text. Open oldest first with the newest at the foot. Load older messages above without moving the reader's place. Show a multicast once, with authorised delivery states behind the count and the viewer’s own private replies below.

Show each role name with an automatically assigned colour stable in the topology. Pair ↑ with “May direct” and name whom the grant reaches. Pair each state icon with text. Use the server's independent judgements for listening, presence and [waiting mail](../your-own.md#8-when-a-session-stops). A session can be silent after 15 minutes and still count as listening for 20 minutes after its last ask. Another can be present without asking. Show last asked and last heard separately. Distinguish just joined, never asked and nobody bound. Keep a waiting warning until the server clears it, even at zero unread. On a closed branch name the position needing attention. Show the snapshot time.

## Writing where you are

Write below the conversation. **Inform** is the default even for one recipient. **Ask for work** sends a directive and needs the corresponding grant. Keep the composer outside inspected history. A separate “Write as yourself” action opens the recipient in With me. A reply to a session shows the generation it will reach. Never substitute its successor. A deliberate send to a numbered position can instead wait for whoever holds it.

For a team or group, show the current sessions with checkboxes. Include silent sessions, exclude vacant and draining positions and label child teams separately. Start with the exact team or group. At `@`, match names before team prefixes, qualify duplicates by path and show the resulting selection beside the text. Down or Tab enters suggestions, Enter chooses and Escape dismisses. Block Send while a name is unresolved. Keep the final names and count visible. Removing the last name leaves an empty selection. Restoring everyone requires an explicit choice and review.

Use [multicast's explicit selection](multicast.md#7-can-the-sender-choose-a-few) of one to 30 distinct position ids with their observed generations in one topology. **[One topology per send](../decisions/601-send-scope.md).** Read across the topologies you can see. Choose one before writing from the workspace node. Show the full audience before sending. At 31, explain the limit and let the writer narrow the list. Never span topologies or split a send into batches. The server computes the permitted candidates. A team selection sends the displayed list, so a later join cannot add someone unseen. At commit it rechecks the selection and grants together. A stale selection sends nothing. Refresh and review any changed audience again. A missing grant must not disclose who failed it.

Review a whole audience and every request for work to several sessions. Show every name and ask “Send to these sessions?” with the count. For a directive say “Several sessions may do the same work.” Keep the question, warning and Cancel in view while only the names scroll. Cancel keeps the text and selection. Confirm submits exactly the reviewed kind, text and recipients. Changing any invalidates confirmation. Show the sender each delivery’s progress and returns. A recipient sees only how many others got a copy.

## Pages and identity

The host renders HTML from checked core operations. The core returns data. It owns the access decision for every query and command, including requests for a fragment or a count. The host never reads workspace tables to fill a page. This keeps a direct URL and the same action in the CLI subject to the same grants. [Turbo](https://turbo.hotwired.dev) follows ordinary links and updates a frame for the selected conversation. Each URL also returns a complete page.

Run `politburo web` with an existing person or owner credential. The CLI opens a short-lived, single-use link. Keep the original credential out of the browser. A landing GET shows a Continue form so link previews cannot consume it. Submit by POST, redeem once atomically through the host and redirect to a clean URL. Suppress referrers, request logging of secrets and caching on this path. A replay or expiry asks for a new link.

The [Better Auth trial](https://github.com/politburo/politburo/issues/569) must demonstrate link redemption and passkey registration, use, listing and removal before this ships. Bind to the existing directory id or configured owner id. Never create a person from a display name. Offer a passkey after sign-in. Losing it leaves the CLI link available. Verify origin and relying party at the host. Check session expiry, directory generation and removal on each call. Token renewal ends existing browser sessions. A browser session grants no token-only directory powers.

**Without script**, follow links and submit forms, including Continue, receipt and a single send. Use named checkboxes and a server-rendered review page for several. Refresh explicitly for new mail. Passkey prompts, live updates, inline suggestions, automatic draft recovery and the growing text area need script. The server must still validate every choice, including confirmation.

## What a page reads

Each new read takes the authenticated person, workspace and scope. Check current access before selecting, counting or loading bodies. Use the same unknown answer for a missing or forbidden id. A tree node is a filter, never proof of access. Page by a stable sequence cursor scoped to the query, with at most 50 results and an explicit Older link. A refresh starts at the newest end. A changed filter starts a new cursor.

| View | Existing source | Proposed operation and missing data |
| --- | --- | --- |
| Tree | `list_positions` gives position state. `workspace_positions` is for the close preview. | A new tree read filters topologies by current role bindings. Read team paths and grants from the topology stream, bindings from role binding streams, the position list from position events and unread counts from the inbox. Use the existing last-heard index for presence. Add groups from the applied entries and open positions when available. Read the server’s last-ask and waiting judgements for authorised ids. |
| Personal inbox | The inbox already projects delivery events. `receive` can hand mail over. `list_unacked` follows a session's listener. | A new query pages the person's inbox without a handover. Reuse its delivery ids, receipt states and returns. Keep the existing person mailbox rule across the workspace. Fetch a chosen message through `fetch`, then use `ack_receipt` and separately `ack_processing`. |
| With me | `list_sent` serves a session. A person also needs their own earlier sends. | A new conversation query joins the viewer's incoming deliveries with their own sends. Index sender, topology, sequence and address from `MessageStored`. Join delivery ids to the inbox for state. The sender can expand one message to see all its outcomes. |
| Between sessions | No observer operation exists. | Use the same index with a separate access check. Include only deliveries from a position to a position or named session in this topology. Show the body and recorded endpoints with their delivery state. Exclude personal mail even when an owner asks. |

Build the conversation index in the send transaction and rebuild it from the log. For the viewer’s own incoming mail, GET serves a body only after its handover. Read permitted bodies once per message id from existing body storage. Keep delivery state in the inbox, including returns. Retain the generation recorded at send time where present. For a position address never infer the historical reader from today's binding. Check replay against live pages after replacement, retirement and a role change. Apply the visibility filter before grouping by message or computing counts. A recipient sees only their copy and the original other-recipient count.

**[Who can inspect](../decisions/601-inspection.md).** For [#116](https://github.com/politburo/politburo/issues/116), require `read_threads` over both positions on each visible delivery. Check the grant alone. Owners have it and [admins](mcp-tool-surface.md#peoples-mailboxes) will too under #526. With mixed recipients, show only the deliveries between positions. No other person sees mail with a person at either end. Observation appends no event, advances no listener cursor and sends no notification. Check log, counts and receipts before and after inspection. The viewer's own sender history needs no observer grant.

## When the answer is lost

Issue an opaque command id with each form. Bind the submission to the authenticated person and scope. Preserve the reviewed request with a server-verified digest of the exact text, kind and ordered recipients. Issue a signed review token for the final selection when confirmation is required. Check the token against the submitted fields. A changed form needs a new review and id. Use the existing send command and its stored outcome for duplicate submissions. Test two simultaneous taps and a response dropped after commit. There must be one message and one set of deliveries.

Keep a separate draft per person, workspace, topology, conversation and recipient selection, including generations. Keep it in tab session storage, never in a URL. Cancel returns to the same draft. Switching conversations must not fill a different composer. A failed refresh keeps the text. Clear it on confirmed success, explicit discard or sign-out. If storage is unavailable, preserve the current form and warn before leaving.

After a lost answer say **Send unconfirmed**. Keep the submitted text, id and selection together. A checked outcome query looks up that person's send command in the same workspace. Show the recorded result if known. If unknown, offer to retry only the identical request with the same id. Absence alone cannot prove that the first request failed. Block a fresh send of that draft until resolved. Without script the original POST can be resubmitted with the same id. A validation refusal renders the populated form again.

## Live changes and sleep

Use a separate subscription on the [hibernating WebSocket transport](runtime-and-deployment.md) used for waiting receives. A page is no session listener. It must never count as presence, take over a hold or call receive. Cap browser subscriptions separately so they cannot displace session waits. Keep only a subscription id, scope and expiry in the socket attachment. No open transaction, timer, heartbeat or periodic request keeps the workspace awake.

Subscribe before the snapshot read and coalesce hints that arrive during it. After a relevant commit, send a content-free invalidation to authorised subscribers. Check access before routing even a hint. Close on expiry at next use, sign-out or lost access. Recheck on each HTTP read. A hint causes a fresh frame read, never a patch to local authority. On reconnect or returning to a tab, reload the visible snapshot to cover missed hints. Retry with bounded exponential backoff and jitter. When disconnected show the last successful time and a Retry action. Keep the last view distinct from an empty team. On a definite access refusal clear protected content.

Follow arrivals only at the foot of the conversation. Otherwise show **New messages** and keep the reader's place. Preserve focus, scroll and unsent text on Back. Never replace a focused composer or an open review. Signal that the selection needs checking and revalidate before sending.

Measure an idle workspace with zero, one and ten open pages over equal intervals. Compare object activations, awake duration, requests, storage operations and socket traffic against a waiting listener alone. Require sleep after idle, no recurring work from a quiet page and one successful refresh after eviction and a new delivery. Repeat with a burst and a disconnected tab. Record the counts before enabling live updates.

## Browser boundaries

Render text through escaping templates, including names, references, attributes and Turbo fragments. Use the CLI's [visible text rules](../../packages/cli/src/visible/visible.ts) for controls, separators and hidden Unicode, preserving tabs and newlines only in bodies. Never interpret mail as HTML or a Turbo action. Make only explicit HTTP or HTTPS references clickable. Display the parsed host separately, reject embedded credentials and open external links with no opener or referrer. Never preview, prefetch or load a resource named by mail.

Serve pinned Turbo, scripts, icons and fonts from the same origin. Use a restrictive content security policy with default, objects, base URI and framing denied. Allow only local scripts, styles, fonts and images, same-origin forms and the deployment's own HTTPS and secure socket connections. No inline handlers or third-party scripts. Give the session cookie Secure, HttpOnly, SameSite=Lax and a host-only scope. Check exact Origin and a session-bound anti-forgery token on every mutating form, including sign-in with its pre-session token. Check Origin on the socket upgrade. GET never mutates. Disable shared caching and Turbo snapshots for private pages. On Back revalidate before restoring focus and scroll. Test forged forms, cross-origin sockets and hostile text with a network recorder.

## What calls for attention

Start with in-page notices. They work without device permission or contacting a push service. Store a person's sparse overrides in the host's workspace settings, keyed by person and stable scope id, outside the event log. Offer **All**, **To me**, **Off** and **Inherit**. Default the workspace to To me. Resolve the nearest explicit choice up the tree for each visible delivery. Remove an override to follow the parent again. Deduplicate by delivery id. Never use a setting to widen visibility.

Always show uncollected mail in its permitted inbox or waiting count, even under Off. A muted branch must not conceal mail nobody picked up. Test inherited mute, an explicit child override and a lost role. Keep web push for a separate opt-in decision. It needs permission, a service worker, protected subscription endpoints, application server keys and delivery through the browser vendor's push service. That external request is outside this version. A home screen shortcut needs none of it.

## Checks at the limits

At 320 CSS pixels and 200% text size, wrap long paths and unbroken bodies. Keep full names available without hover. Stack panes before controls overlap. Use a scrollable names list with a fixed review question and controls. Check the longest valid names, a maximum-size message and a tree of at least 40 positions with the last selected. Keep the server's byte limit and show an error without losing text.

Use ordinary headings, links, labelled controls and disclosure buttons with expanded state. Expose the selected conversation, recipient count and duplicate-work warning to a screen reader. Announce changes politely without rereading the entire thread. Keep visible focus, return it to the invoking control on Cancel and offer a route past a long tree. Test sign-in through reply and a changed audience by keyboard alone and with a screen reader. Repeat without colour, with reduced motion and on a touch screen.

## Proposed order

Each step is one pull request and ends in a browser check. The [sign-in trial](https://github.com/politburo/politburo/issues/569) comes first.

1. **Answer from a phone.** After #569, sign in, see personal mail, choose one message and send one answer. List the workspaces covered. Check an empty inbox, a lost answer and Back. This needs neither groups nor multicast.
2. **Complete inbox coverage.** Reconcile membership hints, merge pages and retry a partial answer. Exercise a removal during a read.
3. **Read the team.** Add the tree and personal conversations. Add group nodes when [#332](groups.md) exposes open positions. Verify that resizing preserves selection.
4. **Observe session mail.** Add inspection under `read_threads` and the combined view. Prove that looking appends nothing and changes no count.
5. **Follow changes.** Keep open pages current through sleep, a dropped connection and a changed role.
6. **Address several sessions.** After [#571](multicast.md), select and review a team or explicit list. Add group selection once #332 exposes it. Race confirmation against a replacement.
7. **Choose notifications.** Set and inherit preferences. Test a muted parent with uncollected mail.

Inviting, replacing and ending sessions wait. They can displace a session and need their own review of authority and consequences. A session's own status line waits for [#570](https://github.com/politburo/politburo/issues/570). Allow adding the site to a phone's home screen now. A later iPhone app should reuse the pages. Choose its wrapper then.
