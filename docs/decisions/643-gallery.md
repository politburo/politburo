# Where can a developer inspect the component states? (#643)

A local server mounts the [gallery](../../packages/web/src/gallery/gallery-route.tsx) on a fresh web app, so it uses the page policy and real components without registering a development route in the deployed Worker. Each theme has a separate URL so a browser can capture either at phone width, even with scripts disabled.

Decided by builders-3 for [#643](https://github.com/politburo/politburo/issues/643), 31 Dec 2026.
