import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pinnedEnola } from "./enola.ts";

// The web view's layer rules (#630), each shown failing on a deliberate breach
// and passing on what it allows, since a rule that matches nothing reports
// success. They stay here, run by every check, because every later page stands
// on them: a Biome or enola upgrade that quietly stops one fails this file.

const root = join(import.meta.dirname, "..", "..");
const biome = join(root, "node_modules", ".bin", "biome");

// Biome reports no diagnostics for a file read from standard input, so each
// breach is written into a scratch folder of its own holding this checkout's
// biome.json, lint plugins and the manifests its dependency rule reads, under
// the path it would have in the checkout.
const lintScratch = mkdtempSync(join(tmpdir(), "web-lint-"));
afterAll(() => rmSync(lintScratch, { recursive: true, force: true }));

const COPIED = ["biome.json", "lint", "package.json", "packages/web/package.json"];
let linted = 0;

/** Biome's verdict on one file, written where `path` says in a copy of the checkout's configuration. */
function lint(path: string, source: string): { readonly passed: boolean; readonly output: string } {
  const folder = join(lintScratch, `case-${linted++}`);
  for (const copied of COPIED) cpSync(join(root, copied), join(folder, copied), { recursive: true });
  // biome.json reads git's ignore file, so the folder is a repository.
  spawnSync("git", ["init", "--quiet"], { cwd: folder });
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), source);
  const result = spawnSync(biome, ["lint", "--max-diagnostics=50", path], { cwd: folder, encoding: "utf8" });
  return { passed: result.status === 0, output: `${result.stdout}${result.stderr}` };
}

const SYNCHRONOUS_PAGE = `import { Heading, Paragraph } from "../design-system/text.tsx";
import type { JSX } from "hono/jsx/jsx-runtime";

export function SomePage(props: { readonly title: string }): JSX.Element {
  return (
    <>
      <Heading level={1} text={props.title} />
      <Paragraph text="words" />
    </>
  );
}
`;

describe("Biome on the web package", () => {
  it("accepts a page composed of synchronous components", () => {
    const verdict = lint("packages/web/src/some/some-page.tsx", SYNCHRONOUS_PAGE);
    expect(verdict.output).not.toMatch(/×/);
    expect(verdict.passed).toBe(true);
  });

  it("refuses a type assertion in a .tsx file", () => {
    const verdict = lint(
      "packages/web/src/some/some-page.tsx",
      "export function name(value: unknown): string {\n  return value as string;\n}\n",
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.output).toMatch(/type assertion/i);
  });

  for (const extension of ["ts", "tsx"]) {
    it(`refuses a platform import in a .${extension} file`, () => {
      const verdict = lint(
        `packages/web/src/some/some.${extension}`,
        'import { env } from "cloudflare:workers";\n\nexport const here = env;\n',
      );
      expect(verdict.passed).toBe(false);
      expect(verdict.output).toMatch(/platform module/);
    });

    it(`refuses a Node import in a .${extension} file`, () => {
      const verdict = lint(
        `packages/web/src/some/some.${extension}`,
        'import { readFileSync } from "node:fs";\n\nexport const read = readFileSync;\n',
      );
      expect(verdict.passed).toBe(false);
    });

    it(`refuses an import of the host in a .${extension} file`, () => {
      const verdict = lint(
        `packages/web/src/some/some.${extension}`,
        'import { worker } from "@politburo/host-cloudflare";\n\nexport const here = worker;\n',
      );
      expect(verdict.passed).toBe(false);
      expect(verdict.output).toMatch(/cannot see a host/);
    });
  }

  for (const [what, source, said] of [
    [
      "the host by path",
      'import { worker } from "../../../host-cloudflare/src/index.ts";\n\nexport const here = worker;\n',
      /cannot reach another package by path/,
    ],
    [
      "another package's internals",
      'import { parseId } from "@politburo/core/src/id/id.ts";\n\nexport const here = parseId;\n',
      /imports no other package's internals/,
    ],
    ["the CLI by name", 'import { main } from "@politburo/cli";\n\nexport const here = main;\n', /cannot see the CLI/],
    ["process", "export const here = process.env;\n", /process/],
  ] as const) {
    it(`refuses ${what}`, () => {
      const verdict = lint("packages/web/src/some/some.ts", source);
      expect(verdict.passed).toBe(false);
      expect(verdict.output).toMatch(said);
    });
  }

  it("refuses each of Hono's ways to write markup from a string or to build an element unseen", () => {
    for (const [imported, said] of [
      ['import { raw } from "hono/html";', /writes no markup from a string/],
      ['import { html } from "hono/html";', /writes no markup from a string/],
      ['import { raw } from "hono/utils/html";', /writes no markup from a string/],
      ['import { Style } from "hono/css";', /writes no markup from a string/],
      ['import { rawCssString } from "hono/css";', /writes no markup from a string/],
      ['import { jsx } from "hono/jsx";', /builds elements only as JSX/],
      ['import { createElement } from "hono/jsx";', /builds elements only as JSX/],
      ['import { cloneElement } from "hono/jsx";', /builds elements only as JSX/],
      ['import { jsxs } from "hono/jsx/jsx-runtime";', /builds elements only as JSX/],
      ['import { jsxTemplate } from "hono/jsx/jsx-runtime";', /builds elements only as JSX/],
      ['import { jsxAttr } from "hono/jsx/jsx-runtime";', /builds elements only as JSX/],
      ['import { jsxEscape } from "hono/jsx/jsx-runtime";', /builds elements only as JSX/],
      ['import { jsxDEV } from "hono/jsx/jsx-dev-runtime";', /builds elements only as JSX/],
      ['import { createElement } from "hono/jsx/dom";', /builds elements only as JSX/],
      ['import { jsx } from "hono/jsx/dom/jsx-runtime";', /builds elements only as JSX/],
      ['import { renderToReadableStream } from "hono/jsx/streaming";', /builds elements only as JSX/],
      ['import { signal } from "hono/jsx/signal";', /builds elements only as JSX/],
      ['import { jsxRenderer } from "hono/jsx-renderer";', /builds elements only as JSX/],
      ['import * as hono from "hono/jsx";', /builds elements only as JSX/],
      ['import hono from "hono/jsx";', /builds elements only as JSX/],
      ['import * as runtime from "hono/jsx/jsx-runtime";', /builds elements only as JSX/],
      ['import runtime from "hono/jsx/jsx-runtime";', /builds elements only as JSX/],
      ['import * as dev from "hono/jsx/jsx-dev-runtime";', /builds elements only as JSX/],
    ] as const) {
      const name = /^import (?:\* as |\{ )?(\w+)/.exec(imported)?.[1];
      expect(name, imported).toBeDefined();
      for (const path of ["packages/web/src/some/some.ts", "packages/web/src/design-system/some.tsx"]) {
        const verdict = lint(path, `${imported}\n\nexport const here = [${name}];\n`);
        expect(verdict.passed, `${path}: ${imported}`).toBe(false);
        expect(verdict.output, `${path}: ${imported}`).toMatch(said);
      }
    }
  });

  it("allows the types a component names from Hono", () => {
    const verdict = lint(
      "packages/web/src/design-system/some.tsx",
      'import type { Child } from "hono/jsx";\nimport type { JSX } from "hono/jsx/jsx-runtime";\n\nexport function Some(props: { readonly children: Child }): JSX.Element {\n  return <div>{props.children}</div>;\n}\n',
    );
    expect(verdict.output).not.toMatch(/×/);
    expect(verdict.passed).toBe(true);
  });

  it("refuses an element's HTML set from a string, as an attribute or carried in props, in the design system too", () => {
    for (const [path, source] of [
      [
        "packages/web/src/design-system/some.tsx",
        'import type { JSX } from "hono/jsx/jsx-runtime";\n\nexport function Some(props: { readonly body: string }): JSX.Element {\n  return <div dangerouslySetInnerHTML={{ __html: props.body }} />;\n}\n',
      ],
      [
        "packages/web/src/design-system/some.tsx",
        'import type { JSX } from "hono/jsx/jsx-runtime";\n\nexport function Some(props: { readonly body: string }): JSX.Element {\n  const set = { dangerouslySetInnerHTML: { __html: props.body } };\n  return <div {...set} />;\n}\n',
      ],
      ["packages/web/src/some/some.ts", 'export const set = { "dangerouslySetInnerHTML": { __html: "words" } };\n'],
      [
        "packages/web/src/some/some.ts",
        "declare const dangerouslySetInnerHTML: { readonly __html: string };\n\nexport const set = { dangerouslySetInnerHTML };\n",
      ],
      ["packages/web/src/some/some.ts", 'export const set = { ["dangerouslySetInnerHTML"]: { __html: "words" } };\n'],
      ["packages/web/src/some/some.ts", 'export const set = { [`dangerouslySetInnerHTML`]: { __html: "words" } };\n'],
    ] as const) {
      const verdict = lint(path, source);
      expect(verdict.passed, source).toBe(false);
      expect(verdict.output, source).toMatch(/HTML set from a string/);
    }
  });

  it("refuses an import of the web view in the core, by name and by path", () => {
    for (const from of ["@politburo/web", "../../../web/src/index.ts"]) {
      const verdict = lint(
        "packages/core/src/some/some.ts",
        `import { webApp } from "${from}";\n\nexport const here = webApp;\n`,
      );
      expect(verdict.passed, from).toBe(false);
      expect(verdict.output, from).toMatch(/cannot (see the web view|reach another package by path)/);
    }
  });

  it("refuses a raw HTML tag outside the design system, opening or self-closing", () => {
    for (const tag of ["<div>words</div>", "<br />"]) {
      const verdict = lint(
        "packages/web/src/some/some-page.tsx",
        `import type { JSX } from "hono/jsx/jsx-runtime";\n\nexport function SomePage(): JSX.Element {\n  return ${tag};\n}\n`,
      );
      expect(verdict.passed, tag).toBe(false);
      expect(verdict.output, tag).toMatch(/raw HTML tag outside design-system/);
    }
  });

  it("allows a raw HTML tag inside the design system", () => {
    const verdict = lint(
      "packages/web/src/design-system/some.tsx",
      'import type { JSX } from "hono/jsx/jsx-runtime";\n\nexport function Some(): JSX.Element {\n  return <div class="some" />;\n}\n',
    );
    expect(verdict.output).not.toMatch(/×/);
    expect(verdict.passed).toBe(true);
  });

  it("refuses an async component however it is declared, in a page and in the design system", {
    timeout: 60_000,
  }, () => {
    for (const declared of [
      "export async function Some(): Promise<JSX.Element> {\n  return <Heading level={1} text={await read()} />;\n}\n",
      "export const Some = async (): Promise<JSX.Element> => <Heading level={1} text={await read()} />;\n",
      "export const Some = async function (): Promise<JSX.Element> {\n  return <Heading level={1} text={await read()} />;\n};\n",
      "export default async function (): Promise<JSX.Element> {\n  return <Heading level={1} text={await read()} />;\n}\n",
      "export const some = {\n  async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  },\n};\n",
      "export class Some {\n  async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  }\n}\n",
      "export class Some {\n  static async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  }\n}\n",
      "export class Some {\n  public override async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  }\n}\n",
      "export class Some {\n  static /* the page's */ async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  }\n}\n",
      "export class Some {\n  static // the page's\n  async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  }\n}\n",
      "export class Some {\n  static // the page's\n  // and its reads\n  async render(): Promise<JSX.Element> {\n    return <Heading level={1} text={await read()} />;\n  }\n}\n",
      "export class Some {\n  async *items(): AsyncGenerator<string> {\n    yield await read();\n  }\n}\n",
    ]) {
      const source = `import type { JSX } from "hono/jsx/jsx-runtime";\nimport { Heading } from "../design-system/text.tsx";\n\ndeclare function read(): Promise<string>;\n\n${declared}`;
      for (const path of ["packages/web/src/some/some-page.tsx", "packages/web/src/design-system/some.tsx"]) {
        const verdict = lint(path, source);
        expect(verdict.passed, `${path}: ${declared}`).toBe(false);
        expect(verdict.output, `${path}: ${declared}`).toMatch(/async function in a component file/);
      }
    }
  });

  it("allows a synchronous method after its modifiers, with a comment between them or not", { timeout: 60_000 }, () => {
    for (const declared of [
      'export class Some {\n  static render(): JSX.Element {\n    return <Heading level={1} text="some" />;\n  }\n}\n',
      'export class Some {\n  static // the page\'s\n  render(): JSX.Element {\n    return <Heading level={1} text="some" />;\n  }\n}\n',
      'export class Some {\n  static /* the page\'s */ render(): JSX.Element {\n    return <Heading level={1} text="some" />;\n  }\n}\n',
      'export class Some {\n  static // async here\n  render(): JSX.Element {\n    return <Heading level={1} text="some" />;\n  }\n}\n',
      'export class Some {\n  static /* async here */ render(): JSX.Element {\n    return <Heading level={1} text="some" />;\n  }\n}\n',
      "export const Some = (asyncValue: string): JSX.Element => <Heading level={1} text={asyncValue} />;\n",
    ]) {
      const verdict = lint(
        "packages/web/src/some/some-page.tsx",
        `import type { JSX } from "hono/jsx/jsx-runtime";\nimport { Heading } from "../design-system/text.tsx";\n\n${declared}`,
      );
      expect(verdict.output, declared).not.toMatch(/async function in a component file/);
      expect(verdict.passed, declared).toBe(true);
    }
  });

  it("allows a route to await its reads", () => {
    const verdict = lint(
      "packages/web/src/some/some-route.tsx",
      "declare function read(): Promise<string>;\n\nexport async function someRoute(): Promise<string> {\n  return await read();\n}\n",
    );
    expect(verdict.output).not.toMatch(/×/);
    expect(verdict.passed).toBe(true);
  });
});

// enola and Biome know a route and a presenter only by the end of the file's
// name, so a file that is one by name and ends otherwise, such as
// `welcome-route.ts` or `welcome-presenter.tsx`, would leave every layer rule
// without a word. Each is named one way only, and its test after it.
const LAYER_NAME = /route|presenter/i;
const LAYER_ENDING = /-route(\.test)?\.tsx$|-presenter(\.test)?\.ts$|-(route|presenter)\.test\.tsx?$/;

/** The files named as a route or a presenter that end as neither, which the layer rules cannot see. */
function misnamedLayers(paths: readonly string[]): readonly string[] {
  return paths.filter((path) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    return LAYER_NAME.test(name) && !LAYER_ENDING.test(name);
  });
}

describe("the web package's file names", () => {
  it("name every route and presenter as the layer rules expect", () => {
    const source = join(root, "packages", "web", "src");
    const paths = readdirSync(source, { recursive: true, encoding: "utf8" });
    expect(paths.some((path) => path.endsWith("-route.tsx"))).toBe(true);
    expect(misnamedLayers(paths)).toEqual([]);
  });

  it("refuses a route or a presenter by any other ending", () => {
    const breaches = [
      "welcome/welcome-route.ts",
      "welcome/welcome-presenter.tsx",
      "welcome/welcome.route.tsx",
      "welcome/welcomeRoute.tsx",
      "welcome/route.tsx",
      "welcome/welcome-presenter.js",
    ];
    expect(misnamedLayers(breaches)).toEqual(breaches);
    expect(
      misnamedLayers([
        "welcome/welcome-route.tsx",
        "welcome/welcome-route.test.ts",
        "welcome/welcome-presenter.ts",
        "welcome/welcome-presenter.test.ts",
        "welcome/welcome-page.tsx",
      ]),
    ).toEqual([]);
  });
});

// enola runs on a small repository written for each breach, with this
// checkout's rules, so a breach never touches the checkout. Its files are
// production-shaped, since enola leaves test files out of its graph.
describe("enola on the web package", () => {
  let enola = "";
  let scratch = "";

  beforeAll(() => {
    const binary = pinnedEnola(root);
    if ("problem" in binary) throw new Error(binary.problem);
    enola = binary.path;
    scratch = mkdtempSync(join(tmpdir(), "web-layers-"));
    // The first run on a machine downloads enola, with retries.
  }, 120_000);

  afterAll(() => {
    if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
  });

  const PACKAGES = ["core", "web", "host-cloudflare", "cli"];

  /** enola's verdict on the workspace's packages plus the given files, committed. */
  function check(
    name: string,
    files: Readonly<Record<string, string>>,
  ): { readonly passed: boolean; readonly output: string } {
    const repository = join(scratch, name);
    const written: Record<string, string> = {
      "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
      "package.json": '{ "name": "scratch", "private": true }\n',
      "packages/web/src/welcome/welcome-route.tsx": 'export function welcomeRoute(): string {\n  return "route";\n}\n',
      "packages/web/src/welcome/welcome-presenter.ts":
        'export function presentWelcome(): string {\n  return "words";\n}\n',
      "packages/web/src/design-system/text.tsx": 'export function Text(): string {\n  return "text";\n}\n',
    };
    for (const name of PACKAGES) {
      written[`packages/${name}/package.json`] =
        `{ "name": "@politburo/${name}", "type": "module", "exports": { ".": "./src/index.ts" } }\n`;
      written[`packages/${name}/src/index.ts`] = "export const value = 1;\n";
    }
    Object.assign(written, files);
    for (const [path, text] of Object.entries(written)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), text);
    }
    copyFileSync(join(root, "enola-intent.yaml"), join(repository, "enola-intent.yaml"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.name=check", "-c", "user.email=check@example.invalid", ...args], {
        cwd: repository,
      });
    git("init", "--quiet");
    git("add", "--all");
    git("commit", "--quiet", "--message", name);
    const result = spawnSync(enola, ["check", "--base=HEAD", "--fail-on=constraints,cycles", "."], {
      cwd: repository,
      encoding: "utf8",
    });
    return { passed: result.status === 0, output: `${result.stdout}${result.stderr}` };
  }

  it("passes the layers as they are meant to be", { timeout: 60_000 }, () => {
    const verdict = check("allowed", {
      "packages/web/src/welcome/welcome-page.tsx": `import { Text } from "../design-system/text.tsx";\nimport { value } from "@politburo/core";\n\nexport function WelcomePage(): string {\n  return \`$\{Text()}$\{value}\`;\n}\n`,
      "packages/web/src/welcome/welcome-route.tsx": `import { presentWelcome } from "./welcome-presenter.ts";\nimport { WelcomePage } from "./welcome-page.tsx";\n\nexport function welcomeRoute(): string {\n  return \`$\{presentWelcome()}$\{WelcomePage()}\`;\n}\n`,
    });
    expect(verdict.output).toMatch(/PASS/);
    expect(verdict.passed).toBe(true);
  });

  let breaches = 0;
  for (const [rule, files] of [
    [
      "web-sees-no-host",
      {
        "packages/web/src/app.ts":
          'import { value } from "@politburo/host-cloudflare";\n\nexport const here = value;\n',
      },
    ],
    [
      "web-sees-no-host",
      {
        "packages/web/src/app.ts":
          'import { value } from "../../host-cloudflare/src/index.ts";\n\nexport const here = value;\n',
      },
    ],
    [
      "core-sees-no-web",
      { "packages/core/src/web.ts": 'import { value } from "@politburo/web";\n\nexport const here = value;\n' },
    ],
    [
      "core-sees-no-web",
      { "packages/core/src/web.ts": 'import { value } from "../../web/src/index.ts";\n\nexport const here = value;\n' },
    ],
    [
      "design-system-sees-no-route",
      {
        "packages/web/src/design-system/link.tsx":
          'import { welcomeRoute } from "../welcome/welcome-route.tsx";\n\nexport function Link(): string {\n  return welcomeRoute();\n}\n',
      },
    ],
    [
      "design-system-sees-no-presenter",
      {
        "packages/web/src/design-system/link.tsx":
          'import { presentWelcome } from "../welcome/welcome-presenter.ts";\n\nexport function Link(): string {\n  return presentWelcome();\n}\n',
      },
    ],
    [
      "presenter-sees-no-route",
      {
        "packages/web/src/welcome/welcome-presenter.ts":
          'import { welcomeRoute } from "./welcome-route.tsx";\n\nexport function presentWelcome(): string {\n  return welcomeRoute();\n}\n',
      },
    ],
    [
      "packages-never-cycle",
      {
        "packages/web/src/index.ts": 'import { value } from "@politburo/cli";\n\nexport const shown = value;\n',
        "packages/cli/src/index.ts": 'import { shown } from "@politburo/web";\n\nexport const value = shown;\n',
      },
    ],
    [
      "core-declares-no-politburo-package",
      {
        "packages/core/package.json":
          '{ "name": "@politburo/core", "type": "module", "exports": { ".": "./src/index.ts" }, "dependencies": { "@politburo/web": "workspace:*" } }\n',
      },
    ],
    [
      "web-declares-no-host",
      {
        "packages/web/package.json":
          '{ "name": "@politburo/web", "type": "module", "exports": { ".": "./src/index.ts" }, "dependencies": { "@politburo/host-cloudflare": "workspace:*" } }\n',
      },
    ],
  ] as const) {
    const breach = Object.entries(files)
      .map(
        ([path, text]) =>
          `${path} (${
            text
              .match(/from "([^"]+)"|"(@politburo\/(?:host-cloudflare|web))": "workspace/)
              ?.slice(1)
              .join("") ?? ""
          })`,
      )
      .join(", ");
    it(`fails ${rule} on a breach in ${breach}`, { timeout: 60_000 }, () => {
      const verdict = check(`breach-${breaches++}`, files);
      expect(verdict.passed).toBe(false);
      expect(verdict.output).toMatch(new RegExp(`${rule}`));
    });
  }
});
