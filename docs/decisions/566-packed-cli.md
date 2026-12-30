# Which CLI should the release tests run? (#566)

Run the installed tarball on each supported Node line against the local HTTP test server. The job that publishes verifies the build digest again so that it can publish the tested bytes without running the package with release permissions.

The issue sets the release checks. The author chose a separate Vitest root for the local server and installed CLI, 30 Dec 2026.
