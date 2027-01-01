import { Secret } from "@politburo/core";
import { expect, it } from "vitest";
import { passkeysPage } from "./passkeys-route.tsx";

it("renders names as text and keeps removal usable without script", async () => {
  const page = passkeysPage(
    { person: "<viewer>", csrf: new Secret(""), keys: [{ id: "example", name: "<script>work</script>" }] },
    { stylesheet: "/style", turbo: "/turbo", passkeys: "/passkeys.js" },
  );
  const html = await page.text();
  expect(html).toContain("&lt;viewer&gt;");
  expect(html).toContain("&lt;script&gt;work&lt;/script&gt;");
  expect(html).toContain('action="/passkeys/remove"');
  expect(html).toContain("Confirm removal");
  expect(html.indexOf("&lt;script&gt;")).toBeLessThan(html.indexOf(">Remove<"));
  expect(html.indexOf("Confirm removal")).toBeLessThan(html.indexOf("Renewing"));
  expect(html).toContain('role="status" aria-live="polite"');
  expect(html).toContain('src="/passkeys.js"');
  expect(html).toContain('content="no-cache"');
  expect(html).toContain("JavaScript");
  expect(html).toContain('href="/workspaces"');
});
