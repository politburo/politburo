# How much does one hint read? (#635 part 5)

Read exactly one workspace through the [inbox reader](../../packages/web/src/inbox/refresh-workspace.ts). A hint chooses among workspaces that answered the tab's last checked read. The workspace checks access again. A refusal removes its rows and count. A timeout leaves the tab without a fresh answer. Neither case starts a search of the other workspaces.

The [refresh form](../design/web-view.md#live-changes-and-sleep) binds the signed page and any validated timeout boundaries to the viewer, session and filter. A changed scope needs a new page. The tab must check which request it is still waiting for because two requests can start from the same signed value. No browser connection starts automatically in this step.
