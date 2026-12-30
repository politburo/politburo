# How long should hooks remember a retired position? (#299)

Keep a local notice for each session bound to the position or told about it, so it cannot mistake a new session's state for its own. The next report-in removes a notice more than 30 days after it was written or last matched, so idle records need no manual cleanup.

Decided by the [owners](https://github.com/politburo/politburo/issues/299#issuecomment-8211677975), 30 Dec 2026.
