# Who may push release tags? (#502)

Only the lead who releases holds the deploy key that can push release tags. The key is the tag ruleset's sole bypass because an administrator bypass also lets every session using that account push tags. The [rules for main](../build-loop.md#who-can-push-release-tags-and-change-main) require a pull request with a passing `check` and allow no bypass.

Decided by the maintainer on 29 Dec 2026.
