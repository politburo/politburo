import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledAssetsModule, GENERATED } from "./web-assets.ts";

const PACKAGE = join(import.meta.dirname, "..", "..");

describe("the web view's bundled assets", () => {
  it("are committed as the generator writes them from the pins and the stylesheet", () => {
    // On a failure, run `node tools/web-assets/web-assets.ts` in the host's folder and commit what it writes.
    expect(readFileSync(join(PACKAGE, GENERATED), "utf8")).toBe(bundledAssetsModule());
  });

  it("carry the licences of Turbo and Stimulus at the versions pinned", () => {
    const manifest: unknown = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
    const pins = Reflect.get(Reflect.get(Object(manifest), "devDependencies"), "@hotwired/turbo");
    const module = bundledAssetsModule();
    expect(module).toContain(`@hotwired/turbo ${String(pins)}\\n\\nMIT License\\n\\nCopyright © 2026 37signals LLC`);
    expect(module).toContain("@hotwired/stimulus 3.2.2\\n\\n# MIT License\\n\\nCopyright © 2021 Basecamp, LLC.");
    expect(module).toContain("The above copyright notice and this permission notice shall be included");
  });
});
