import type { Page } from "@playwright/test";
import { test, expect, focusEditor, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// The finding quick-info card in the editor: it stays open under the pointer, View details opens the finding's details,
// the tier badge explains the tiers, and the keyboard reaches it (F8 opens it focused, Enter opens details, Esc closes).

const card = (page: Page) => page.getByRole("dialog", { name: /^Finding:/ });

/** Open routes.py (one finding, no fix yet) with nothing selected and the AI panel on Chat, so View details has work to do. */
async function openRoutes(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  const item = page.locator('[data-finding="f_bill_idor"] > button');
  await item.click(); // opens routes.py
  await expect(page.getByRole("tab", { name: "routes.py", selected: true })).toBeVisible();
  await item.click(); // and collapses again
  await page.getByRole("tab", { name: "Chat" }).click();
}

async function hoverMarker(page: Page) {
  const marker = page.locator("[class*=cv-squiggle-]").first();
  // Monaco re-renders the marker's spans, so read its box and move in one retried step. A few small moves, as a hand
  // makes: Monaco reports a hover only once the pointer moves inside the editor.
  await expect(async () => {
    const box = await marker.boundingBox();
    expect(box).not.toBeNull();
    for (const dx of [2, 5, 8]) await page.mouse.move(box!.x + dx, box!.y + box!.height / 2);
    await expect(card(page)).toBeVisible({ timeout: 1000 });
  }).toPass();
}

test("the card stays open while the pointer moves onto it, and View details opens the finding's details", async ({ page }) => {
  await openRoutes(page);
  await hoverMarker(page);
  // Slowly, the way a person moves: across the line below the marker and onto the card.
  const details = card(page).getByRole("button", { name: "View details" });
  const b = (await details.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 30 });
  await page.waitForTimeout(500); // longer than every hide delay
  await expect(card(page)).toBeVisible();
  await details.click();
  await expect(card(page)).toBeHidden();
  await expect(page.getByRole("tab", { name: /^Findings/, selected: true })).toBeVisible();
  const item = page.locator('[data-finding="f_bill_idor"]');
  await expect(item.getByRole("button", { expanded: true })).toBeVisible();
  await expect(item.getByText("Problem", { exact: true })).toBeVisible();
  await expect(item.getByText("How to fix", { exact: true })).toBeVisible();
  await expect(item.getByText(/No fix suggested yet/)).toBeVisible(); // the honest state: nothing was suggested
  await expect(item.getByRole("button", { name: "Suggest fix" })).toBeVisible();
});

test("the card stays open under the pointer when the editor re-renders the marker the pointer came from", async ({ page }) => {
  await openRoutes(page);
  await hoverMarker(page);
  const tier = card(page).getByRole("button", { name: /AI suggestion: what this tier means/ });
  const b = (await tier.boundingBox())!;
  // What Monaco does whenever it draws a line again: new spans in the old ones' place. The old marker's pointerout never comes, so
  // React reports no pointerenter on the card.
  await page.locator(".view-line", { has: page.locator("[class*=cv-squiggle-]") }).first().evaluate((line) => line.replaceChildren(...[...line.childNodes].map((n) => n.cloneNode(true))));
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.waitForTimeout(700); // longer than every hide delay
  await expect(card(page)).toBeVisible();
  await page.mouse.move(b.x + 500, b.y + 250, { steps: 5 }); // and it still closes once the pointer leaves it
  await expect(card(page)).toBeHidden();
});

test("View details clears a panel filter that would hide the finding", async ({ page }) => {
  await openRoutes(page);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.getByRole("group", { name: "Filter by severity" }).getByRole("button", { name: /^Critical/ }).click(); // a filter the high finding does not match
  await page.getByRole("tab", { name: "Chat" }).click();
  await hoverMarker(page);
  await card(page).getByRole("button", { name: "View details" }).click();
  await expect(page.locator('[data-finding="f_bill_idor"]').getByRole("button", { expanded: true })).toBeVisible();
});

test("clicking the tier badge explains the three tiers in one sentence each", async ({ page }) => {
  await openRoutes(page);
  await hoverMarker(page);
  const tier = card(page).getByRole("button", { name: /AI suggestion: what this tier means/ });
  // Stable states only: the pointer rests on the badge (inside the card) and the card is still there before the click.
  await tier.hover();
  await expect(card(page)).toBeVisible();
  await tier.click();
  const note = page.getByRole("note", { name: "Evidence tiers" });
  await expect(note).toBeVisible();
  await expect(tier).toHaveAttribute("aria-expanded", "true");
  // While it is open the card never hides by itself: not after every hide delay, not when the pointer leaves the card.
  await page.waitForTimeout(700);
  await expect(note).toBeVisible();
  const box = (await card(page).boundingBox())!;
  await page.mouse.move(box.x + box.width + 40, box.y - 30, { steps: 5 }); // off the card, over the editor
  await page.waitForTimeout(700);
  await expect(note).toBeVisible();
  await expect(card(page)).toBeVisible();
  await expect(note).toContainText("Deterministic: A fixed rule matched this code");
  await expect(note).toContainText("AI suggestion: The analysis engine's opinion");
  await expect(note).toContainText("Validated: Proven in the sandbox");
  await expect(tier).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape"); // the explainer closes first, the card stays
  await expect(note).toBeHidden();
  await expect(card(page)).toBeVisible();
});

test("keyboard: F8 opens the next finding's card focused, Enter opens details, Esc closes, F8 steps", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await focusEditor(page);
  await page.keyboard.press("F8");
  await expect(card(page)).toBeVisible();
  const details = card(page).getByRole("button", { name: "View details" });
  await expect(details).toBeFocused();
  expect(await details.evaluate((e) => getComputedStyle(e).outlineStyle)).not.toBe("none"); // visible focus
  const first = await card(page).getAttribute("aria-label");

  await page.keyboard.press("F8"); // next finding, the card follows
  await expect(card(page)).not.toHaveAttribute("aria-label", first!);
  await expect(card(page).getByRole("button", { name: "View details" })).toBeFocused();
  await page.keyboard.press("Shift+F8"); // and back
  await expect(card(page)).toHaveAttribute("aria-label", first!);

  await page.keyboard.press("Escape");
  await expect(card(page)).toBeHidden();
  expect(await page.evaluate(() => !!document.activeElement?.closest(".monaco-editor"))).toBe(true); // back in the editor

  await page.keyboard.press("F8");
  await expect(card(page)).toBeVisible();
  const title = (await card(page).getAttribute("aria-label"))!.replace(/^Finding: /, "");
  await page.keyboard.press("Enter");
  await expect(card(page)).toBeHidden();
  const expanded = page.getByRole("button", { expanded: true }).filter({ hasText: title });
  await expect(expanded).toBeVisible();
  await expect(expanded).toBeFocused(); // the keyboard carries on in the details
});

test("the card's next-finding button does what its F8 label says", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await focusEditor(page);
  await page.keyboard.press("F8");
  const first = await card(page).getAttribute("aria-label");
  await card(page).getByRole("button", { name: "Next finding (F8)" }).click();
  await expect(card(page)).not.toHaveAttribute("aria-label", first!);
});
