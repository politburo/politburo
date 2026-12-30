# What can a device show about new mail? (#601)

Include [push notifications](../design/web-view.md#push-notifications) in this version with consent on each device. Push follows [notification settings](../design/web-view.md#what-calls-for-attention) unless overridden and can include mail the person may observe. Show only “New message in &lt;workspace&gt;” because the notice passes through the browser vendor’s service and may appear on a lock screen.

Decided by the maintainer, 30 Dec 2026.

Under All, keep observed mail eligible even after the receiving session acknowledges it. Its receipt tells us nothing about what the observer has seen. Sessions usually acknowledge within seconds, so dropping those deliveries during the proposed 30-second wait would defeat All.
