import { expect, type Page, test } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });
const key = "politburo.reply.reference";
const draft = { body: "Old draft", reference: "urn:old", kind: "inform", id: "" };

async function delay(page: Page, id: string, kind = draft.kind) {
  let release = () => {};
  const scripts = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/assets/*.js", async (route) => {
    await scripts;
    await route.continue();
  });
  await page.goto("/gallery/reply/reference", { waitUntil: "commit" });
  const form = page.locator(".composer");
  const body = form.locator("textarea");
  const reference = form.locator('[name="reference"]');
  await expect(body).toHaveAttribute("rows", "3");
  await form.evaluate(
    (el, { key, saved }) => {
      el.dataset.previous = "same";
      sessionStorage.setItem(key, JSON.stringify(saved));
    },
    { key, saved: { ...draft, id, kind } },
  );
  return {
    form,
    body,
    reference,
    connect: async () => {
      release();
      await expect(body).toHaveAttribute("rows", "1");
    },
  };
}

test("a correction before startup wins while untouched fields restore from the draft", async ({ page }) => {
  const { form, reference, body, connect } = await delay(page, "");
  await reference.fill("urn:corrected");
  await connect();
  await expect(body).toHaveValue(draft.body);
  await expect(form.locator('[value="inform"]')).toBeChecked();
  await expect(reference).toHaveValue("urn:corrected");
  await expect(reference).toBeFocused();
  await expect(page.locator("#reference-error")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".composer textarea")).toHaveAttribute("rows", "1");
  await expect(reference).toHaveValue("urn:corrected");
});

test("typed body and changed kind survive startup while an untouched reference restores", async ({ page }) => {
  const { form, reference, body, connect } = await delay(page, "", "direct");
  await body.fill("New draft");
  await form.locator('[value="inform"]').check();
  await connect();
  await expect(body).toHaveValue("New draft");
  await expect(form.locator('[value="inform"]')).toBeChecked();
  await expect(reference).toHaveValue(draft.reference);
});

test("startup restores all fields of an untouched ordinary draft", async ({ page }) => {
  const { form, reference, body, connect } = await delay(page, "");
  await connect();
  await expect(body).toHaveValue(draft.body);
  await expect(form.locator('[value="inform"]')).toBeChecked();
  await expect(reference).toHaveValue(draft.reference);
});

test("a correction to the matching previous attempt stays editable", async ({ page }) => {
  const { form, reference, body, connect } = await delay(page, "same");
  const initial = await body.inputValue();
  await reference.fill("urn:corrected");
  await connect();
  await expect(body).toHaveValue(initial);
  await expect(reference).toHaveValue("urn:corrected");
  await expect(form.locator(".reply-edit")).toBeVisible();
  await expect(page.locator("#reference-error")).toHaveCount(0);
});

test("only the pending attempt can be checked and the startup edits return after settlement", async ({ page }) => {
  const { form, reference, body, connect } = await delay(page, "pending");
  await body.fill("New draft");
  await reference.fill("urn:corrected");
  await connect();
  await expect(form.locator(".reply-edit")).toBeHidden();
  await expect(page.getByRole("button", { name: "Check result" })).toBeFocused();
  await expect(form.locator(".reply-pending .body")).toHaveText(draft.body);
  expect(
    await form.evaluate((el) =>
      el.dispatchEvent(
        new SubmitEvent("submit", {
          bubbles: true,
          cancelable: true,
          submitter: el.querySelector(".reply-send"),
        }),
      ),
    ),
  ).toBe(false);
  await expect(form.locator(".reply-pending .body")).toBeVisible();
  const sent = (await (await page.request.get("/gallery/reply/sent")).text())
    .replace('data-draft="sent"', 'data-draft="reference"')
    .replace('data-previous=""', 'data-previous="pending"');
  const posts: URLSearchParams[] = [];
  await page.route("**/workspaces?reply=1&segment=open", (route) => {
    posts.push(new URLSearchParams(route.request().postData() ?? ""));
    return route.fulfill({ contentType: "text/html", body: sent });
  });
  await page.getByRole("button", { name: "Check result" }).click();
  await expect(form).toHaveAttribute("data-state", "sent");
  expect(posts).toHaveLength(1);
  expect(Object.fromEntries(posts[0] ?? [])).toMatchObject({
    action: "recover",
    attempt: "pending",
    body: draft.body,
    reference: draft.reference,
    kind: draft.kind,
  });
  await expect(body).toHaveValue("New draft");
  await expect(reference).toHaveValue("urn:corrected");
  await expect(form.locator('[value="direct"]')).toBeChecked();
});

test("clearing a field is an edit even when a saved reference exists", async ({ page }) => {
  const { reference, connect } = await delay(page, "");
  await reference.fill("");
  await connect();
  await expect(reference).toHaveValue("");
  await expect(page.locator("#reference-error")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".composer textarea")).toHaveAttribute("rows", "1");
  await expect(reference).toHaveValue("");
});

for (const outcome of ["confirmed", "rejected"]) {
  test(`startup edits return after a ${outcome} result outside the conversation`, async ({ page }) => {
    const { body, reference, connect } = await delay(page, "pending");
    await body.fill("New wording");
    await reference.fill("urn:new");
    await connect();
    const result = (await (await page.request.get(`/gallery/reply/${outcome}`)).text())
      .replace(/data-draft="[^"]*"/, 'data-draft="reference"')
      .replace('data-id=""', 'data-id="pending"');
    await page.route("**/workspaces?reply=1&segment=open", (route) =>
      route.fulfill({ contentType: "text/html", body: result }),
    );
    await page.getByRole("button", { name: "Check result" }).click();
    await expect(page.locator(".reply-result")).toBeVisible();
    await expect
      .poll(() => page.evaluate((k) => JSON.parse(sessionStorage.getItem(k) ?? "null"), key))
      .toEqual({
        body: "New wording",
        reference: "urn:new",
        kind: "direct",
        id: "",
      });
    await page.goto("/gallery/reply/reference");
    await expect(body).toHaveAttribute("rows", "1");
    await expect(body).toHaveValue("New wording");
    await expect(reference).toHaveValue("urn:new");
  });
}

for (const freeSpace of [false, true]) {
  test(`a full tab keeps startup edits beside the pending reply, space returns: ${freeSpace}`, async ({ page }) => {
    const { form, body, reference, connect } = await delay(page, "pending", "direct");
    await body.fill("Unsaved line\nSecond line");
    await reference.fill("urn:copy");
    await form.locator('[value="inform"]').check();
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (document.documentElement.dataset.full === "yes") throw new DOMException("Full", "QuotaExceededError");
        write.call(this, name, value);
      };
      document.documentElement.dataset.full = "yes";
    });
    await connect();
    const warning = form.locator(".reply-warning");
    await expect(warning).toBeVisible();
    await expect(warning).toContainText("Copy");
    await expect(warning).toContainText("Inform");
    await expect(warning).toContainText("urn:copy");
    expect(await warning.textContent()).toContain("Unsaved line\nSecond line");
    await expect(form.locator(".reply-edit")).toBeHidden();
    await expect(form.locator(".reply-pending .body")).toHaveText(draft.body);
    expect(await page.evaluate((k) => JSON.parse(sessionStorage.getItem(k) ?? "null"), key)).toEqual({
      ...draft,
      id: "pending",
      kind: "direct",
    });
    if (freeSpace)
      await page.evaluate(() => {
        delete document.documentElement.dataset.full;
      });
    const result = (await (await page.request.get("/gallery/reply/sent")).text())
      .replace('data-draft="sent"', 'data-draft="reference"')
      .replace('data-previous=""', 'data-previous="pending"');
    await page.route("**/workspaces?reply=1&segment=open", (route) =>
      route.fulfill({ contentType: "text/html", body: result }),
    );
    const posted = page.waitForRequest("**/workspaces?reply=1&segment=open");
    await page.getByRole("button", { name: "Check result" }).press("Enter");
    expect(Object.fromEntries(new URLSearchParams((await posted).postData() ?? ""))).toMatchObject({
      action: "recover",
      attempt: "pending",
      body: draft.body,
      reference: draft.reference,
      kind: "direct",
    });
    await expect(form).toHaveAttribute("data-state", "sent");
    if (freeSpace) {
      await expect(body).toHaveValue("Unsaved line\nSecond line");
      await expect(reference).toHaveValue("urn:copy");
      await expect(form.locator('[value="inform"]')).toBeChecked();
    }
  });
}

test("stopping Check with a full tab keeps the copy and explains how to reopen the original", async ({ page }) => {
  const { form, body, reference, connect } = await delay(page, "pending", "direct");
  await body.fill("Copy me\nSecond line");
  await reference.fill("urn:copy");
  await form.locator('[value="inform"]').check();
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  await connect();
  const posts: URLSearchParams[] = [];
  let entered = () => {},
    release = () => {};
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/workspaces?reply=1&segment=open", async (route) => {
    posts.push(new URLSearchParams(route.request().postData() ?? ""));
    entered();
    await wait;
    await route.abort();
  });
  const check = page.getByRole("button", { name: "Check result" });
  await check.press("Enter", { noWaitAfter: true });
  await held;
  const warning = form.locator(".reply-warning");
  try {
    await (await page.context().newCDPSession(page)).send("Page.stopLoading");
    await expect(warning).toContainText("reopen this conversation");
    await expect(warning).toContainText("Check result");
    await expect(warning).toContainText("Copy");
    await expect(warning).toContainText("Inform");
    await expect(warning).toContainText("urn:copy");
    expect(await warning.textContent()).toContain("Copy me\nSecond line");
    await expect(form.locator("button:visible")).toHaveCount(0);
    expect(posts).toHaveLength(1);
    expect(Object.fromEntries(posts[0] ?? [])).toMatchObject({
      action: "recover",
      attempt: "pending",
      body: draft.body,
      reference: draft.reference,
      kind: "direct",
    });
  } finally {
    release();
  }
  await page.goto("/gallery/reply/reference");
  await expect(check).toBeFocused();
  await expect(form.locator(".reply-pending .body")).toHaveText(draft.body);
  await expect(form.locator('[name="attempt"]')).toHaveValue("pending");
  expect(posts).toHaveLength(1);
});

test("the writing card keeps draft text and kind when its reference is removed", async ({ page }) => {
  await page.goto("/gallery/reply/write");
  const card = page.locator("form.composer");
  await expect(card).toHaveCSS("border-radius", "22px");
  await expect(card.locator(".reply-to")).toContainText("app/dispatch");
  const send = card.getByRole("button", { name: "Send reply" });
  const quiet = await send.evaluate((el) => getComputedStyle(el).backgroundColor);
  await card.getByRole("radio", { name: "Ask for work" }).check();
  await card.getByText("Add a reference").press("Enter");
  const reference = card.getByLabel("Reference (optional)");
  await reference.fill("urn:print:17");
  await card.getByText("Add a reference").press("Enter");
  const field = card.locator("textarea");
  await field.fill("Ready to print");
  await expect(send).not.toHaveCSS("background-color", quiet);
  await expect(card.locator(".reply-chip")).toHaveText("urn:print:17");
  await card.getByRole("button", { name: "Remove reference" }).press("Enter");
  await expect(field).toBeFocused();
  await page.reload();
  await expect(field).toHaveValue("Ready to print");
  await expect(reference).toHaveValue("");
  await expect(card.getByRole("radio", { name: "Ask for work" })).toBeChecked();
  await expect(card.getByRole("button", { name: "Remove reference" })).toHaveCount(0);
});

for (const enabled of [true, false]) {
  test.describe(enabled ? "enhanced writing" : "plain writing", () => {
    test.use({ javaScriptEnabled: enabled, viewport: { width: 390, height: 844 } });
    test("phone controls stay large enough in both writing cards", async ({ page }) => {
      for (const path of [
        "/gallery/reply/write",
        "/gallery/teams?workspace=shop&with=me&topology=publishing&position=proofreader&compose=write",
      ]) {
        await page.goto(path);
        const card = page.locator("form.composer");
        await expect(card.locator("textarea")).toHaveAttribute("rows", enabled ? "1" : "3");
        const summary = card.locator("summary");
        await summary.press("Enter");
        const reference = card.getByLabel("Reference (optional)");
        await reference.fill("urn:print:17");
        for (const control of [
          card.getByRole("radio", { name: "Inform" }),
          card.getByRole("radio", { name: "Ask for work" }),
          summary,
          reference,
          card.locator(".reply-send"),
          ...(enabled ? [card.locator(".reply-remove"), card.locator(".reply-discard")] : []),
        ]) {
          const box = await control.boundingBox();
          expect(box?.height).toBeGreaterThanOrEqual(44);
          expect(box?.width).toBeGreaterThanOrEqual(44);
        }
        if (!enabled) {
          await reference.fill("");
          await expect(reference).toHaveValue("");
        }
      }
    });
  });
}
