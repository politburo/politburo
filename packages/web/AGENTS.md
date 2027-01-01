# Working in the web package

Rules for changing `@politburo/web`, the web view. The design is [docs/design/web-view.md](../../docs/design/web-view.md); its section [From request to page](../../docs/design/web-view.md#from-request-to-page) names the layers and [Checks that enforce the layers](../../docs/design/web-view.md#checks-that-enforce-the-layers) the rules that hold them. The repository's [AGENTS.md](../../AGENTS.md) applies here too.

## Layout

- **A feature keeps its route, presenter and page in one folder,** named after the feature, as `src/welcome/` does. The checks know a layer by its file's suffix: `-route.tsx` for a route, `-presenter.ts` for a presenter, and any other `.tsx` outside `design-system/` for a page. A file named as a route or presenter that ends otherwise, such as `-route.ts`, is refused by a test, since every layer rule would miss it. A route is `.tsx` even when it renders one page, since enola takes a layer's glob only as a file name and the core already has a `-route.ts` file of its own.
- **Shared components live in `src/design-system/`,** the one folder where a raw HTML tag may be written. A page is composed of its components; when none fits, add one there.
- **`src/app/web-app.ts` builds the Hono app** that the package exports. A host mounts it, and the host serves the assets, headers and sign-in (issue #642).

## The checks

- **`tools/check/web-layers.test.ts` proves each rule on a deliberate breach** and on what it allows, in Biome and enola alike. A new rule of the web view adds its breach there, so an upgrade that silently stops a rule fails the tests.
- **Biome reports no diagnostics for a file read from standard input** (version 2.6), only whether the text is formatted, so a lint breach is written to a scratch folder holding a copy of `biome.json`, `lint/` and the manifests the dependency rule reads.
- **Every function in a component's `.tsx` file is refused if it is `async`,** by `lint/web-no-async-component.grit`, whichever way it is declared; a route may await, since it runs the reads before rendering.
- **enola leaves test files out of its graph,** so its breaches are written to a small repository with this checkout's `enola-intent.yaml`, on production-shaped paths.

- **Show every changed page state** in [phone screenshots and a journey video](../../docs/build-loop.md#show-page-changes-working) made by the browser test with fixed data. Keep sign-in values out of recordings.

## Text and links

- **Text from another party goes through the core's visible rules,** `visibleLine` and `visibleBody`, before it is rendered, and Hono's JSX escapes it. A component never sets `dangerouslySetInnerHTML` or builds markup from a string: `lint/web-no-inner-html.grit` refuses the one, as an attribute or a key in props, and `biome.json` bars Hono's `raw`, `html` and `hono/css`, and all of its JSX modules but the types `Child` and `JSX`, that would do the other. A route's `context.html()` and an element named through a variable are past the lint: [the design](../../docs/design/web-view.md#checks-that-enforce-the-layers) says what to look for.
- **`ExternalLink` is the only way to link outside the web view.** It follows only an `http` or `https` address with no username or password, opens it with no opener and no referrer, and shows its host beside the words, so a link cannot pass for another. Any other address is shown beside the words as text, but one that may hold a credential, a user name alone included, which is not shown at all: a web address as the parser reads it, any other by an at sign after `//`.

## Types

- **A component returns `JSX.Element`, imported as a type from `hono/jsx/jsx-runtime`.** `hono/jsx` exports no `JSX` namespace, and its `JSXNode` is not what a JSX expression's type is, since Hono's element may be a promise.
- **The package's compiler settings name the DOM library,** since Hono's JSX types name the browser's event types. The types therefore allow a DOM global such as `document`, which the server has not: no check refuses one yet, so a component that reaches for one fails only when it runs.
