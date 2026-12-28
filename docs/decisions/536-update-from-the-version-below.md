# The platform run updates from the highest version below the tarball's (#536)

The release suite on the platform sets up its update from the highest release npm holds below the tarball's, by SemVer's precedence and passing over pre-releases, since a team updates from a release, not from the version npm's `latest` tag names, so a patch to an older line is tested as the update a team on that line makes. It refuses, before any deploy, a tarball whose version npm holds already and one with no version below it, since there is then no update to test. The update check in CI ([#501](501-update-check.md)) still updates from `latest`, which this does not change.

In the same change, a deploy run as a process group keeps what its command printed until both its pipes close, closing them itself a second after the group ends if a process that left the group holds them, or at once on an interrupt after the command's exit; a limit that falls in that second no longer marks a command that ended on its own as stopped ([#535](https://github.com/politburo/politburo/issues/535)); no output was seen lost before, so this is the contract Node gives, not a fix of a loss seen.

Decided by the owners on issue #536, 28 Dec 2026, labelling it ready with this ruling; the fix of #535 in the same pull request by the lead, directing issue #536.
