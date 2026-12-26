import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace } from "./fixtures";

// The honest states of the cloud allowance on mock data: a lane or the quota used up, a private repository without an approved
// provider, "Earlier messages summarised", and the admin panel's lane and health cards. No vendor, model, key or address may
// show anywhere, and nothing may be called the best of anything.

const FORBIDDEN = /inception|mercury|frontier|sk_[a-z0-9]{8}|ollama|openai|claude|anthropic|gemini|groq|nvidia|kimi|127\.0\.0\.1|localhost/i;

async function ask(page: import("@playwright/test").Page, query: string) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await page.evaluate((q) => history.replaceState(history.state, "", location.pathname + q), query); // the mock's switch for this page
  const box = page.getByLabel("Message the assistant");
  await box.fill("What should I fix first?");
  await box.press("Enter");
}

for (const [flag, words] of [
  ["assistant-allowance", "Assistant allowance is used up"],
  ["scan-allowance", "Scanning allowance is used up"],
  ["quota", "Cloud analysis quota is used up"],
  ["private", "Cloud analysis for private repositories needs a provider approved for private code"],
] as const) {
  test(`the assistant says plainly: ${words}`, async ({ page }) => {
    await ask(page, `?ai=${flag}`);
    await expect(page.getByRole("status").filter({ hasText: words })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Nothing was changed" })).toBeVisible();
    expect(await page.locator("body").innerText()).not.toMatch(FORBIDDEN);
  });
}

test("a long conversation says its earlier messages were summarised", async ({ page }) => {
  await ask(page, "?summarised=1");
  await expect(page.getByRole("status").filter({ hasText: "Earlier messages summarised" })).toBeVisible();
  await expect(page.getByText("Earlier messages summarised").first()).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(FORBIDDEN);
});

test.describe("the admin panel's cloud cards", () => {
  for (const colorScheme of ["dark", "light"] as const) {
    for (const contrast of ["no-preference", "more"] as const) {
      test(`${colorScheme}, contrast ${contrast}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme, contrast });
        await gotoSignedIn(page, "/admin", { admin: true });
        await page.getByRole("tab", { name: "Cloud" }).click();
        const scan = page.getByRole("region", { name: "Code review and security allowance" });
        await expect(scan.getByText("Running low")).toBeVisible();
        await expect(scan.getByText("85% used · 15% left")).toBeVisible();
        await expect(page.getByRole("region", { name: "Assistant allowance" }).getByText("Within its share")).toBeVisible();
        const health = page.getByRole("region", { name: "Cloud provider 1 health" });
        await expect(health.getByText("Working")).toBeVisible();
        await expect(health.getByText(/2 rate limits/)).toBeVisible();
        expect(await page.locator("main").innerText()).not.toMatch(FORBIDDEN);
        const { violations } = await new AxeBuilder({ page }).include("main").analyze();
        expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
      });
    }
  }

  test("fits a 390 px window", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoSignedIn(page, "/admin", { admin: true });
    await page.getByRole("tab", { name: "Cloud" }).click();
    await expect(page.getByRole("region", { name: "Cloud provider 1 health" })).toBeVisible();
    expect(await horizontalOverflow(page)).toBe(0);
  });
});
