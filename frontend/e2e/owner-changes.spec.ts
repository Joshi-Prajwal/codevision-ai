import { test, expect, gotoSignedIn, horizontalOverflow, MOD } from "./fixtures";
import type { Page } from "@playwright/test";

// The owner-approved layout and copy changes: a calmer workspace for people who never changed it (a saved layout always
// wins), the trust state at the top of the workspace, and Home leading with what needs action.

/** Whether the bottom panel is open: its height (a collapsed panel is 0 px tall and inert; its clipped tabs still have a box). */
const bottomOpen = (page: Page) => page.locator("[data-panel]#bottom").evaluate((el) => el.getBoundingClientRect().height > 0 && !(el as HTMLElement).inert);

test("a new user's workspace shows explorer, editor and findings; the outline, queue and bottom panel wait", async ({ page }) => {
  await gotoSignedIn(page, "/workspace", {}, { freshLayout: true });
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await expect(page.getByRole("tree").first()).toBeVisible();
  await expect(page.getByRole("tab", { name: /Findings/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "OUTLINE" })).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: /^QUEUE/ })).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => bottomOpen(page)).toBe(false);
  // Each is one click or its shortcut away, and what the person opens stays open.
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+j`);
  await expect.poll(() => bottomOpen(page)).toBe(true);
  await page.getByRole("button", { name: "OUTLINE" }).click();
  await page.getByRole("button", { name: /^QUEUE/ }).click();
  await page.reload();
  await expect(page.getByRole("button", { name: "OUTLINE" })).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: /^QUEUE/ })).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => bottomOpen(page)).toBe(true);
});

test("a saved layout wins over the default", async ({ page }) => {
  await gotoSignedIn(page, "/workspace"); // an existing user with the bottom panel, outline and queue open
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await expect.poll(() => bottomOpen(page)).toBe(true);
  await expect(page.getByRole("button", { name: "OUTLINE" })).toHaveAttribute("aria-expanded", "true");
  // Closing it is remembered too.
  await page.locator("main").first().click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+j`);
  await expect.poll(() => bottomOpen(page)).toBe(false);
  await page.reload();
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  expect(await bottomOpen(page)).toBe(false);
});

for (const width of [1440, 390]) {
  test(`the trust chip shows the sandbox, the engine mode and the assistant, and opens the details (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
    await gotoSignedIn(page, "/workspace");
    const chip = page.getByRole("banner").getByRole("button", { name: /^Sandbox isolated, (Cloud|Hybrid|Local), / });
    await expect(chip).toBeVisible();
    if (width > 640) await expect(chip).toContainText(/Sandbox isolated · (Cloud|Hybrid|Local) · AI/);
    else expect((await chip.innerText()).trim()).toBe(""); // the icon alone, named in full
    expect(await chip.innerText()).not.toMatch(/model|provider|worker|gpt|claude|gemini|llama/i);
    // The chip never pushes the bar's other controls off screen.
    for (const name of [/^Notifications/, /^Account menu$/]) {
      const box = await page.getByRole("banner").getByRole("button", { name }).boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= width, `${name} on screen`).toBe(true);
    }
    await chip.click();
    await expect(page.getByRole("dialog", { name: "This repository's code is untrusted" })).toBeVisible();
    expect(await horizontalOverflow(page)).toBe(0);
  });
}

test("the trust chip opens its details also when the repository could not be opened", async ({ page }) => {
  // (found in the live review: the details lived inside the editor area, which an unopened repository doesn't show)
  await gotoSignedIn(page, "/workspace?state=error");
  await expect(page.getByText("Couldn't open this repository")).toBeVisible();
  await page.getByRole("banner").getByRole("button", { name: /^Sandbox isolated, / }).click();
  const details = page.getByRole("dialog", { name: "This repository's code is untrusted" });
  await expect(details).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
});

test("the trust chip stays off screens without a repository open in the workspace", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByRole("banner").getByRole("button", { name: /^Sandbox isolated/ })).toHaveCount(0);
});

test("Home leads with one sentence from the numbers, a Review action, and says the numbers are samples", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  const summary = page.getByRole("region", { name: "Summary" });
  await expect(summary).toBeVisible();
  // The Critical tile reads "Critical", the count, then "N repos": the sentence says the same two numbers.
  const [critical, repos] = ((await summary.locator(".card", { hasText: "Critical" }).innerText()).match(/\d+/g) ?? []).map(Number);
  expect(critical).toBeGreaterThan(0);
  await expect(page.getByText(`${critical} critical findings in ${repos} repositories.`)).toBeVisible();
  await expect(page.getByText("Sample data", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Review findings" }).click();
  await expect(page).toHaveURL(/\/workspace$/);
  await expect(page.getByRole("tab", { name: /Findings/ })).toBeVisible();
});
