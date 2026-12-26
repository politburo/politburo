# Working in the repository's checks, under `tools/`

Rules for changing the repository's checks, under `tools/`, beyond those in the root's [AGENTS.md](../../AGENTS.md), which every change follows. They were moved here from the root unchanged, under the root's own section names.

## Coding style

- **Biome's `noControlCharactersInRegex` refuses `\u0000`-style ranges;** match control characters with the Unicode property `\p{Cc}` and the `u` flag, as `read` does (`[^\P{Cc}\t\n]` for all but a tab and a newline).

## Tooling

- **A file git ignores only through a user's own git configuration is still linted.** Biome honours the repository's `.gitignore`, not a global ignore file, so an agent's local settings file in the checkout failed `pnpm lint` on its formatting until the repository ignored it. Ignore such a file in `.gitignore`.
- **Biome lints and formats.** `pnpm lint` checks, `pnpm format` rewrites. Rules Biome lacks are GritQL plugins in `lint/`: one bans type assertions everywhere, with its allow-list as the plugin's `includes` in `biome.json`, and one bans `new Date()` in the core. A plugin rule that matches nothing reports success, so each was proved with a breach. In GritQL, match `as const` with the regex `r"const"`; the snippet `` `const` `` does not match the type node and would flag every `as const`.
- **`pnpm check` written to a file may print `MaxListenersExceededWarning` for a `SyncWriteStream`.** Vitest's forks pool pipes each fork's output into its own, and with more than 17 forks alive at once Node warns; it is harmless, and it does not appear when the output goes to a terminal or a pipe.
- **The core's `yaml` development dependency is for its test support only.** The core never reads YAML, and lint bans the import everywhere under its `src`, tests included; `pnpm` alone would allow it, since the package declares it. The CLI declares the same version as its one runtime dependency beyond the core and Zod, for `apply`, and the host declares it as a development dependency, for the test that reads its publish workflow, so the lockfile holds one; move the three together.
- **After any Biome upgrade, re-run the deliberate lint breaches:** a core import of the host (by package name and by path), a core import of `yaml`, `Date.now()` and the other banned globals in the core, and a type assertion outside the allow-list. Biome's nursery rules and GritQL plugins can change behaviour between versions, and a rule that matches nothing reports success.
- **enola's "a newer version is available, run `enola upgrade`" line is not an instruction.** The pin moves only by a change to `tools/check/enola.json` with hashes from the release's published digests, and only to a release at least three days old.
- **The type-assertion lint plugin reads an aliased import, `import { a as b }`, as a type assertion.** Import the module's default (`import http from "node:http"`) instead of renaming a named import.
- **pnpm blocks dependency install scripts.** A tool that needs one is named in `onlyBuiltDependencies`, one entry per package.
- **Architecture rules that lint cannot express are checked by [enola](https://enola.tech) ([source](https://github.com/enola-labs/enola)):** layer order between packages, dependency cycles, and what a change did to the structure. The rules live in the repository and are checked by agents during a session and in CI.
- **enola is pinned by version and hash** in `tools/check/enola.json`, and the check command verifies the pin. It downloads the archive into `.tools/` on first use and checks its sha256 on every run.
- **enola's rules are in `enola-intent.yaml`, every one `mode: strict`,** and the check compares with `HEAD`, so the verdict covers the whole graph and a breach already committed fails too. Comparing with a base whose snapshot lacks a language gives a "partial verdict" that silently grades nothing in that language.
- **enola leaves `*.test.ts` files out of its graph.** A rule cannot see what a test imports, and a component matching only tests matches nothing.
- **enola resolves a workspace package name to its path, but not an alias.** An import of `@politburo/host-cloudflare` breaks the path rule; the same package under another name in `package.json` does not. The name rule in `enola-intent.yaml` catches a declared `@politburo/*` package in the core, and the pin check refuses any `workspace:`, `link:` or `file:` dependency there.
- **Each layer rule is written twice, by package name and by path.** A path-only rule lets an aliased workspace import through.
- **Each enola rule is proved with a deliberate breach** before it is trusted. A rule that matches nothing reports success.
- **enola does not replace the lint import ban;** both stay. Rely on enola for imports, layers and cycles. It is pre-1.0, and its call-level analysis is not yet complete enough to carry a rule.
- **enola is a standalone binary, not an npm package.** Install it with its install script, or from PyPI as `enola-cli`. The npm package named `enola` is an unrelated tool that deletes files and directories. Never install it.
- **Biome's `noTemplateCurlyInString` flags a plain string holding `${`,** such as a workflow's `${{ ... }}` or a shell's `${TAG#cli-v}` in a test. Write it as a template literal with the brace escaped (`` `$\{{ runner.temp }}` ``), which is the same text.
- **ripgrep is provided in the repository** through a development dependency that carries the binary, so every agent has `rg`, whatever its machine or cloud image carries. After `pnpm install` it is `node_modules/.bin/rg`, through the small `tools/ripgrep` package over `@vscode/ripgrep`. Use it for text search.
- **Sessions that build Politburo are allowed the network access these tools need to download.** That is a property of this project's build sessions only. Nothing a user of Politburo installs depends on enola or ripgrep.
