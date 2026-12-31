import { expect, it } from "vitest";
import { signInPage } from "./sign-in-route.tsx";

it("shows past access only under Unconfirmed with no workspace link", async () => {
  const page = signInPage(
    { kind: "signed-in", person: "viewer", workspaces: ["current-scope"], unconfirmed: ["old-scope"], retry: true },
    { stylesheet: "/app.css", turbo: "/app.js" },
  );
  const html = await page.text();
  expect(html).toContain('name="turbo-cache-control" content="no-cache"');
  expect(html).toContain("<p>current-scope</p>");
  expect(html).toContain("<h2>Unconfirmed</h2>");
  expect(html.split("<h2>Unconfirmed</h2>")[1]).toContain("<p>old-scope</p>");
  expect(html.match(/old-scope/g)).toHaveLength(1);
  expect(html).toContain('href="/workspaces?retry=1"');
});
