# What can Find see in the sidebar? (#763 part 2)

[Find](../design/web-view.md#opening-the-team-page) uses only names already on the page. The inbox can narrow its workspace links. Opening one workspace brings its tree, including folded branches. Within that tree, Find shows matching names and their ancestors. A matching branch includes its children. Clear the search to restore the earlier folds. Without script, open branches and use the browser’s Find.

[The whole position row opens With me](https://github.com/politburo/politburo/pull/773#issuecomment-8301425583). Choose Position details in the heading for a 380px panel on the right or a sheet up to 86% of the phone height. Both show the same position snapshot as the conversation. Opening it adds the ordinary details address to browser history without another request. Close, Escape and Back return focus to the information link and leave the draft in place. Forward opens the panel again. Without script or on reload, the address opens a separate page with a fresh access check. The chevron only changes the fold. The selected Inbox row keeps its normal text colour on the blue tint.

A filled green dot means listening. A hollow warning ring means a session holds the position but is not listening. A quiet outlined initial without a dot means no session. Presence is independent. Keep it in the text equivalent and details, with last heard separate from last asked.

A warning uses the [existing mail judgement](637-mail-attention.md). For unread mail without a listener the tree includes the oldest unread time from the same aggregate. Show elapsed time at the snapshot, bounded below by zero. A recorded lapse wins even at zero unread. Show Lapsed because the last ask gives no reliable start time for the lapse.

The [core test](../../packages/core/src/workspace-tree/workspace-tree.test.ts) compares statements and rows before and after a warning starts. The [browser test](../../tools/check/browser/sidebar-tree.spec.ts) checks that filtering and restoring the tree make no requests.
