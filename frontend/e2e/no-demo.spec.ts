import { test, expect, gotoSignedIn, MOD } from "./fixtures";
import type { Page } from "@playwright/test";

// The demo projects and samples are gone: Add repository has two sources, and nothing in the app offers a demo, a sample to
// try or a pre-scanned result (mock mode's own "Sample data" labels are mock mode, and never reach a live build:
// scripts/live-bundle.mts).

const DEMO = /\bdemo\b|try a sample|open sample|pre-scanned|create demo project/i;

const text = (page: Page) => page.evaluate(() => document.body.innerText);

test("Add repository has exactly two sources: My Repos and Paste Any Repo", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog.getByRole("tablist", { name: "Repository source" }).getByRole("tab")).toHaveText(["My Repos", "Paste Any Repo"]);
  for (const tab of ["My Repos", "Paste Any Repo"]) {
    await dialog.getByRole("tab", { name: tab }).click();
    expect(await dialog.innerText()).not.toMatch(DEMO);
  }
});

test("no screen, menu or command offers a demo, a sample to try or a pre-scanned result", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  for (const path of ["/home", "/workspace", "/security", "/history", "/settings?section=all", "/onboarding"]) {
    await page.goto(path);
    await page.waitForLoadState("load");
    await page.waitForTimeout(400);
    expect(await text(page), path).not.toMatch(DEMO);
  }
  await page.goto("/home");
  await page.getByRole("button", { name: "Help" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  expect(await page.getByRole("menu").innerText()).not.toMatch(DEMO);
  await page.keyboard.press("Escape");
  await page.locator("h1").click();
  await page.keyboard.press(`${MOD}+k`);
  const palette = page.getByRole("dialog").filter({ has: page.getByRole("combobox") }).last();
  await expect(palette).toBeVisible();
  expect(await palette.innerText()).not.toMatch(DEMO);
  for (const q of ["demo", "sample", "pre-scanned"]) {
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.type(q);
    await page.waitForTimeout(400); // (the palette matches loosely: "demo" may still find findings, never a demo command)
    expect(await palette.getByRole("option").allInnerTexts()).not.toContainEqual(expect.stringMatching(DEMO));
  }
});
