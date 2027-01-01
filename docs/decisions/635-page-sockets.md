# How can a page wait beside a listener? (#635 part 3)

Give each tab a [hibernating page socket](../design/runtime-and-deployment.md#page-sockets-beside-waiting-receives) with its own tag so it cannot displace a waiting receive. Recheck the session and workspace role before sending even a content-free hint.

The local lead [chose to refuse the newest page when ten are open](https://github.com/politburo/politburo/issues/635#issuecomment-8290725976) on 1 Jan 2027 UTC.
