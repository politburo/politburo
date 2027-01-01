# Does a reply to one session need review? (#633 part 7)

No. [The owners chose](https://github.com/politburo/politburo/pull/717#issuecomment-8276975153) one composer below the conversation. Send immediately to the session recorded on the chosen copy. Never redirect to a replacement. A wider audience still needs the [audience check](../design/web-view.md#replying-in-one-operation).

The form binds one command id to the chosen source and target. The [atomic reply](../design/web-view.md#replying-in-one-operation) sends and records receipt together. After a lost answer, keep the text and id together. Check the [recorded outcome](633-reply-outcome.md) before offering an identical retry. A recorded refusal returns the attempt for correction under a fresh id. When there is no stored answer, preflight may also return fields that could never have reached a decision, such as an invalid reference.

If navigation stops, the original page tells the person to reopen the conversation and check the result. If the mailbox cannot refresh, the same signed-in person can still check the exact pending attempt inline. Show only the submitted reply in place of the unavailable conversation. Do not offer a retry there. If the check confirms success or refusal while the conversation is unavailable, show the answer and submitted text without a form. A changed session gets no submitted text. Checking or replaying an older reply leaves a newer draft or attempt intact.

Decided by the owners, 1 Jan 2027 UTC.
