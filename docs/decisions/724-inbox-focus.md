# Who chooses focus when the inbox loads slowly? (#724)

A control or field the reader has already focused takes precedence over the [inbox](../design/web-view.md) restoring focus on the next frame. The message heading can receive automatic focus before that frame, so it still yields to a saved row. Restore the row’s position in the list even if focus stays in a filter.

Decided for #724, 1 Jan 2027 UTC.
