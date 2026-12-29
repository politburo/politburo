# Who may push release tags? (#502)

The lead who releases authenticates the push with a deploy key that only that lead holds, the sole exception to the ruleset blocking creation, movement and deletion of `cli-v*` and `host-v*` tags. No account or role has an exception because a bypass also applies to every session using that account. The [second ruleset](../build-loop.md#who-can-push-release-tags-and-change-main) blocks force pushes and deletion of `main` and requires a pull request with a passing `check` for every change, so a maintainer must edit the ruleset in an emergency.

Decided by the maintainer on 29 Dec 2026.
