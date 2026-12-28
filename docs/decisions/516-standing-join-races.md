# Keeping a standing join's command id through a failed write and an overlapping run (#516)

Two runs of one conversation take a standing join's command id, and make every change to its file, under a claim on that file, so they send one id; a claim is taken as left only by what a run has watched of it, never by the time written in it, and a run changes or takes away only the id it sent, so a late run never undoes a later run's (the lead's ruling on PR #519). The session is kept under the invite's topology before the variable's, so a write that fails leaves the id for a run again to replay, and there it takes away whatever id is kept, which only a run under the other topology sent. How the claim is watched, taken over and let go is in [Standing invites](../design/standing-invites.md).

Set aside from PR #503 by the lead, and labelled ready by the owners, 28 Dec 2026.
