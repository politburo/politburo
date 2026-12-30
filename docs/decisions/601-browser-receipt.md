# What records receipt in a browser? (#601)

Show the permitted text on a GET without recording anything. [Choosing a message, answering it or marking the visible new messages received](../design/web-view.md#opening-mail) records handover and receipt by POST, so an automatic page load makes no claim for the viewer.

A [reply](../design/web-view.md#replying-in-one-operation) commits its source receipt and answer together so a failed send never leaves a new receipt.

Decided by the owners and the maintainer, 30 Dec 2026.
