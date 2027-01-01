import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUNDLED_ASSETS } from "../../src/web-view/bundled-assets.ts";
import { bundledAssetsModule, GENERATED } from "./web-assets.ts";

const PACKAGE = join(import.meta.dirname, "..", "..");

describe("the web view's bundled assets", () => {
  it("are committed as the generator writes them from the pins and the stylesheet", () => {
    // On a failure, run `node tools/web-assets/web-assets.ts` in the host's folder and commit what it writes.
    expect(readFileSync(join(PACKAGE, GENERATED), "utf8")).toBe(bundledAssetsModule());
  });

  it("names each immutable asset with the first 16 hex digits of its content's SHA-256", () => {
    for (const asset of Object.values(BUNDLED_ASSETS)) {
      const digest = createHash("sha256").update(asset.body).digest("hex").slice(0, 16);
      expect(asset.path).toContain(`-${digest}.`);
    }
  });

  it("styles Turbo's progress bar when the policy refuses its inline style", () => {
    const rule = /\.turbo-progress-bar\s*\{([^}]*)\}/.exec(BUNDLED_ASSETS.stylesheet.body)?.[1];
    expect(rule).toContain("position: fixed");
    expect(rule).toContain("height: 3px");
    expect(rule).toContain("background: var(--accent)");
  });

  it("keeps a link's host legible on the viewer's accent in both themes and quiet elsewhere", () => {
    const css = BUNDLED_ASSETS.stylesheet.body;
    expect(css).toContain("--on-accent: light-dark(#fff, #fff)");
    expect(/^\.own-message\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("color: var(--on-accent)");
    expect(/^\.own-message small\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("color: inherit");
    expect(/^small\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("color: var(--text-quiet)");
  });

  it("carry the pinned script licences and load the passkey controller locally", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
    const pins = Reflect.get(Reflect.get(Object(manifest), "devDependencies"), "@hotwired/turbo");
    const module = bundledAssetsModule();
    expect(module).toContain(`@hotwired/turbo ${String(pins)}\\n\\nMIT License\\n\\nCopyright © 2026 37signals LLC`);
    expect(module).toContain("@hotwired/stimulus 3.2.2\\n\\n# MIT License\\n\\nCopyright © 2021 Basecamp, LLC.");
    expect(module).toContain("@simplewebauthn/browser 13.3.0\\n\\nMIT License\\n\\nCopyright (c) 2020 Matthew Miller");
    expect(BUNDLED_ASSETS.passkeys.body).toContain(BUNDLED_ASSETS.stimulus.path);
    expect(BUNDLED_ASSETS.passkeys.body).not.toContain("./webauthn.js");
    expect(module).toContain("The above copyright notice and this permission notice shall be included");
  });
});
