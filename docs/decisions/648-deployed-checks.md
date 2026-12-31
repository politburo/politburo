# Check the commit before production (#648)

A manual run from `main` verifies the full hashes against that revision before the job with secrets builds a server from source and runs the smoke test and nine CLI checks on the release suite's account. Both jobs that use the account queue in `host-suite` with `queue: max`, so each can delete a previous run's servers safely and a new check cannot displace a waiting release.

Approved by the owners on issue #648, 30 Dec 2026.
