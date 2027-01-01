# Where can a reviewer open browser evidence? (#680)

Attach files in the pull request description where uploads work. The [cloud trial](https://github.com/politburo/politburo/pull/687) could push a parentless commit to `refs/evidence/687` even though direct uploads and the artifact extension failed. A normal clone skips that ref. Signed-out Chromium displayed the images and downloaded the WebM.

Use a branch per pull request only when the host refuses the separate ref. Clones fetch branches, so the lead removes each fallback branch 30 days after closure. Keep the files for one head within 2 MB. Only the author pushes them. The browser job stays read-only.

Decided by the owners, 31 Dec 2026.
