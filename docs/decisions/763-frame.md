# What does opening the sidebar read? (#763 part 1)

Nothing extra. The inbox uses the workspaces that answered and the count for the current view, marked as a subtotal when partial. The team page uses one workspace and the signed-in reader. It has no count across workspaces. Reading one would wake unrelated workspaces.

The [frame](../design/web-view.md#how-the-signed-in-pages-fit-together) has a phone page at `#sidebar` in the same document. Ordinary links open it and return focus to the menu without script. Back restores the earlier view. Opening a workspace still follows its own link. The team page without a selection starts on the sidebar on a phone.

The [split](https://github.com/politburo/politburo/issues/763) keeps the existing rows, conversations and forms in this part. Find appears only in the component gallery until tree search works.
