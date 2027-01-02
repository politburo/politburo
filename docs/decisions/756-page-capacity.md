# How does a full workspace tell a page to wait? (#756)

Browsers hide the HTTP status of a failed socket upgrade. Let a page [opt in on the existing route](../design/runtime-and-deployment.md#page-sockets-beside-waiting-receives) to a private close code only when the workspace has checked access and refused the page for lack of space. [Wait five minutes](../design/web-view.md#live-changes-and-sleep) between automatic attempts for that workspace and let the reader try sooner.

Decided by the lead, 2 Jan 2027.
