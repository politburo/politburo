# Can a step 8 server reopen the directory after step 9? (#634 step 2)

No. The first successful directory transaction that installs [step 9](../design/web-view.md#one-inbox-across-workspaces) records a step the previous opener refuses, even while the three tables are empty. Fix forward from that point and wait for the owners to confirm this schema alone on staging and then production before merging code that uses it.

Decided by the [local lead](https://github.com/politburo/politburo/issues/634#issuecomment-8278159084), 1 Jan 2027 UTC.
