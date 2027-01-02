import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { webCommand } from "../web-command.ts";

// Navigate to a real Worker document first. A fulfilled navigation lacks
// the local address space Chromium needs to open a loopback WebSocket.
// Only this test tab receives the isolated HTML and modules. Every read,
// subscription, form submission and delivery goes through the real Worker.
const origin = "http://127.0.0.1:4174";
const owner = "browser-test-only-synthetic-owner-12345";
test.use({ trace: "off", screenshot: "off", video: "off" });

async function workspace(name: string) {
  async function call<T>(operation: string, body: object, authorization = `Owner ${owner}`): Promise<T> {
    const response = await fetch(`${origin}/w/${name}/v1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Local ${operation} failed (${response.status})`);
    const result: { result: T } = await response.json();
    return result.result;
  }
  const topology = "build";
  const apply = await call<{ positions: { id: string }[] }>("apply_topology", {
    commandId: "create",
    topology,
    baseVersion: 0,
    document: { topology, teams: { app: { lead: { role: "lead" } } } },
  });
  const position = apply.positions[0]?.id;
  if (!position) throw new Error("Local position missing");
  const { code } = await call<{ code: string }>("issue_enrolment_code", { commandId: "issue", topology, position });
  const session = await call<{ token: string }>("report_in", { commandId: "join", code });
  return (body: string) =>
    call(
      "send",
      {
        commandId: body,
        topology,
        to: { kind: "person_role", role: "owner" },
        kind: "inform",
        body,
      },
      `Bearer ${session.token}`,
    );
}

async function signIn(page: Page) {
  const path = await webCommand(origin, owner);
  await page.route(`${origin}/local-open`, (route) => route.fulfill({ status: 302, headers: { location: path } }), {
    times: 1,
  });
  await page.goto(`${origin}/local-open`).catch(() => {
    throw new Error("Local sign-in failed");
  });
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(`${origin}/workspaces`);
}

test("a real local delivery triggers one checked read and no ordinary page connection", async ({ page }) => {
  const name = `live-${crypto.randomUUID()}`;
  const send = await workspace(name);
  const sockets: string[] = [];
  let updates = 0;
  page.on("websocket", (socket) => sockets.push(new URL(socket.url()).pathname));
  page.on("request", (request) => {
    if (new URL(request.url()).searchParams.get("live") === "refresh") updates++;
  });
  await signIn(page);
  expect(sockets).toEqual([]);
  const modules = "../../../../packages/web/src/inbox/";
  for (const file of ["live-inbox.js", "live-view.js"]) {
    const body = readFileSync(new URL(modules + file, import.meta.url), "utf8");
    await page.route(`${origin}/${file}`, (route) => route.fulfill({ contentType: "text/javascript", body }));
  }
  const body = readFileSync(new URL("./fixture.html", import.meta.url), "utf8").replace(
    'followInbox("/workspaces",',
    `followInbox("/workspaces?workspace=${name}",`,
  );
  await page.goto(`${origin}/workspaces?workspace=${name}`);
  await page.route(`${origin}/fixture.js`, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: body.split('<script type="module">')[1]?.split("</script>")[0] ?? "",
    }),
  );
  await page.evaluate((html) => {
    document.body.replaceChildren(...new DOMParser().parseFromString(html, "text/html").body.children);
  }, body);
  await page.addScriptTag({ type: "module", url: "/fixture.js" });
  await expect.poll(() => updates, { timeout: 15000 }).toBe(1);
  await expect(page.locator("#status")).toHaveText(/Current at|Coverage incomplete/);
  expect(sockets).toEqual(["/workspaces"]);
  await send("after-connection");
  await expect(page.getByText("after-connection", { exact: true })).toHaveCount(1);
  expect(updates).toBe(2);
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/workspaces`);
  expect(sockets).toHaveLength(1);
});

test.describe("ordinary inbox without script", () => {
  test.use({ javaScriptEnabled: false });
  test("remains navigable without opening a socket", async ({ page }) => {
    let sockets = 0;
    page.on("websocket", () => sockets++);
    await signIn(page);
    await page.reload();
    await expect(page.getByText("Filters", { exact: true })).toBeVisible();
    expect(sockets).toBe(0);
  });
});
