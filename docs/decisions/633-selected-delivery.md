# How does a page read a selected delivery after the inbox changes? (#633)

Look up the delivery by id in the viewer’s [personal mailbox](../design/web-view.md#what-a-page-reads) because new arrivals can move it off the page. Apply the inbox’s access rules to incoming mail and the viewer’s own returns on every read, including while closed. Reading records nothing, so a refresh cannot acknowledge mail.

Decided by the local lead, 1 Jan 2027.
