# Who chooses focus when the inbox loads slowly? (#724)

A control or field the reader has already focused takes precedence over the [inbox](../design/web-view.md) restoring focus on the next frame. The message heading can receive automatic focus before that frame, so it still yields to a saved row. Restore the saved position unless it would scroll the focused control out of view, in which case keep the current scroll position so the reader can see what Enter will activate.

Decided by the lead, 1 Jan 2027 UTC.
