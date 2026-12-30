# The web view

A person opens an inbox on a phone, chooses a message and answers it in place. On a larger screen they can keep the team in view while they follow a conversation. The browser uses the same identity and grants as the CLI.

[Package 14](../plan.md#dependency-graph), [#601](https://github.com/politburo/politburo/issues/601). The maintainer chose the views and sign-in on 29 and 30 Dec 2026. The mechanisms and order below are proposed for the owners to review. Nothing here adds a browser route yet.

## Opening mail

The inbox brings together deliveries to the signed-in person in the chosen workspace. A wide screen keeps the list beside the selected conversation. Start with no selection. On a phone, choosing a row opens the conversation and Back restores the list, its focus and its scroll position. A tablet shows two panes when both fit at the chosen text size. Resizing never chooses a row.

In a conversation, show the viewer's messages on the right. Give incoming mail to the viewer a distinct background and the words “→ you”. Label every bubble with sender, time and kind. Show the recorded generation where a session is named. A receipt says someone acknowledged the mail. “Done with the message” says nothing about the work.

**Only choosing an incoming delivery acknowledges receipt.** Make that action a labelled form button. A preview, a GET, restoring history, prefetch and a live update are all reads without a handover or ack. The POST checks the caller and that delivery, fetches it by the ordinary handover path and asks for receipt only on success. Use a stable command id on retry. Redirect to a read-only GET. If receipt failed, say so and offer retry. A separate action marks the message done. Neither opening a conversation nor answering acknowledges its other messages.

## Finding the team

Open the workspace, a topology, a team, a group or a position in the tree. Each opens its own conversation. Use **With me** for exchanges involving the viewer, **Between sessions** for permitted observation and **Everything** for their union, with each message once. A parent view can include child teams. Show the scope and let the reader narrow it. Keep send selection separate from this filter.

Show the role name with an automatically assigned colour stable for that role in the topology. Pair ↑ with “May direct” and name whom the grant reaches. Pair each state icon with text. “Listening” means a current listener wait, “Silent” means outside the presence window, “Nobody there” means no bound session. Show “Mail waiting” and its count independently. A session heard recently without a wait gets its last-heard time. Report “Last heard” with the time and the age of the view. Silence establishes nothing about whether the agent stopped.

## Writing where you are

Write below the conversation. **Inform** is the default even for one recipient. **Ask for work** sends a directive and needs the corresponding grant. The observed thread stays read only. To write from it, choose a recipient as yourself. A reply to a session shows the generation it will reach. Never substitute its successor. A deliberate send to a numbered position can instead wait for whoever holds it.

For a team or group, show the current sessions with checkboxes. Include silent sessions, exclude vacant and draining positions and label child teams separately. Start with the exact team or group. At `@`, match names before team prefixes, qualify duplicates by path and show the resulting selection beside the text. Down or Tab enters suggestions, Enter chooses and Escape dismisses. Block Send while a name is unresolved. Keep the final names and count visible. Removing the last name leaves an empty selection. Restoring everyone requires an explicit choice and review.

Use [multicast's explicit selection](multicast.md#7-can-the-sender-choose-a-few) of one to 30 distinct position ids with their observed generations in one topology. At workspace level choose a topology first. A single reviewed send cannot span topologies or split into batches. The server computes the permitted candidates. At commit it rechecks the selection and grants together. A stale selection sends nothing. Refresh and review any changed audience again. A missing grant must not disclose who failed it.

Review a whole audience and every request for work to several sessions. Show the actual names and the question “Send to these 8 sessions?” with the actual count. For a directive say “Several sessions may do the same work.” Keep the question, warning and Cancel in view while only the names scroll. Cancel keeps the text and selection. Confirm submits exactly the reviewed kind, text and recipients. Changing any invalidates confirmation. Show the sender each delivery’s progress and returns. A recipient sees only how many others got a copy.

## Proposed order

Each step is one pull request and ends in a browser check. The [sign-in trial](https://github.com/politburo/politburo/issues/569) comes first.

1. **Answer from a phone.** After #569, sign in, see personal mail, choose one message and send one answer. Check an empty inbox, a lost answer and Back.
2. **Read the team.** Add the tree and personal conversations. Add group nodes when [#332](groups.md) exposes open positions. Verify that resizing preserves selection.
3. **Observe session mail.** Add owner inspection and the combined view. Prove that looking appends nothing and changes no count.
4. **Follow changes.** Keep open pages current through sleep, a dropped connection and a changed role.
5. **Address several sessions.** After [#571](multicast.md), select and review a team or explicit list. Add group selection once #332 exposes it. Race confirmation against a replacement.
6. **Choose notifications.** Set and inherit preferences. Test a muted parent with uncollected mail.

Inviting, replacing and ending sessions wait. They can displace a session and need their own review of authority and consequences. A session's own status line waits for [#570](https://github.com/politburo/politburo/issues/570). Allow adding the site to a phone's home screen now. A later iPhone app should reuse the pages. Choose its wrapper then.
