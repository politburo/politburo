# Can a step 9 server reopen the directory after step 10? (#636 row 7)

No. The first successful directory transaction on the new server installs two empty tables and records their statements. A step 9 server then refuses the directory. A failed transaction leaves step 9 intact. Fix forward once the upgrade commits.

The owners deploy [this directory step](../design/web-view.md#push-notifications) separately, after [the details panel](https://github.com/politburo/politburo/pull/777) and [the inbox changes](https://github.com/politburo/politburo/pull/779) are live. Keep later workspace schema changes separate. This step adds no registration or delivery path and needs no operator input.

Keep the deployment signing pair in the directory. Session expiry must leave subscriptions intact. A browser user can own several devices, including when the user represents the deployment owner. Each subscription depends on the signing row. Losing the pair ends all of them. People must opt in again on each device.

Decided by the [local lead](https://github.com/politburo/politburo/issues/636#issuecomment-8299129248), 2 Jan 2027.
