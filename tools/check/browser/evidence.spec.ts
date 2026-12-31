import { expect, test } from "@playwright/test";

// Only the fixed gallery fixture belongs in this recording. Never submit the form.
test.use({ trace: "off", video: { mode: "on", size: { width: 390, height: 844 } } });

test("the gallery sign-in card changes theme at phone width", async ({ page }, info) => {
  // Isolate the card before the first paint. Omit the other samples and the dummy form values.
  await page.route("**/gallery/{light,dark}", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/<input\b[^>]*>/g, "").replace(/<section>[\s\S]*<\/section>/, "");
    if (body.includes("<input") || body.includes("example.invalid")) throw new Error("Unexpected gallery fixture");
    await route.fulfill({ response, body });
  });
  await page.goto("/gallery/light");
  const card = page.getByRole("heading", { name: "Sign in to Politburo" });
  await expect(card).toBeInViewport();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  // Leave each verified state on screen long enough to read in the recording.
  await page.waitForTimeout(1500);
  await page.getByRole("link", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(card).toBeInViewport();
  const button = page.getByRole("button", { name: "Continue" });
  await button.focus();
  await expect(button).toBeFocused();
  await page.screenshot({ path: info.outputPath("dark.png") });
  await page.waitForTimeout(2000);
});
