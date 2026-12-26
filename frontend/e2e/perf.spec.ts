import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, seedSession } from "./fixtures";

// Monaco and xterm are heavy and browser-only: they load on demand (next/dynamic,
// ssr: false) and never as part of the sign-in or dashboard bundles.

const HEAVY = /monaco|xterm/i;

async function heavyRequests(page: Page, go: () => Promise<unknown>) {
  const urls: string[] = [];
  const onRequest = (r: { url: () => string }) => urls.push(r.url());
  page.on("request", onRequest);
  await go();
  await page.waitForLoadState("networkidle");
  page.off("request", onRequest);
  return urls.filter((u) => HEAVY.test(u));
}

test("sign-in page loads no editor or terminal code", async ({ page }) => {
  expect(await heavyRequests(page, () => page.goto("/login"))).toEqual([]);
});

test("dashboard loads no editor or terminal code", async ({ page }) => {
  await seedSession(page);
  expect(await heavyRequests(page, () => page.goto("/home"))).toEqual([]);
});

test("workspace loads Monaco and xterm on demand", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await page.getByRole("tab", { name: /^Terminal/ }).click();
  await expect(page.locator(".xterm")).toBeVisible();
});
