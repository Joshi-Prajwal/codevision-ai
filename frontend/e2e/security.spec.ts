import type { Locator, Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD, allowScan } from "./fixtures";

// Adversarial input: nothing typed, pasted or put in the URL may execute or render as
// HTML; hostile storage never crashes the app or grants access; no open redirects.

const XSS = [
  `<img src=x onerror="window.__xss=1">`,
  `<script>window.__xss=1</script>`,
  `javascript:window.__xss=1`,
  `"><svg onload="window.__xss=1">`,
  `' OR 1=1; DROP TABLE repos;--`,
  `‮gnp.exe‬ مرحبا 👩🏽‍💻​‌‍﻿`,
  "A".repeat(10_000),
];

/** Nothing injected: no flag, no stray elements from payloads, no page overflow. */
async function assertInert(page: Page) {
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(await page.locator('img[src="x"], svg[onload], script:not([src]):text("__xss")').count()).toBe(0);
  expect(await horizontalOverflow(page), "long input must not widen the page").toBeLessThanOrEqual(0);
}

async function fuzz(page: Page, locate: () => Locator, submit?: () => Promise<void>) {
  for (const payload of XSS) {
    const box = locate();
    await box.fill(payload);
    if (submit) await submit();
    await assertInert(page);
  }
  await locate().fill("");
}

test("XSS: Paste Any Repo URL", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("tab", { name: "Paste Any Repo" }).click();
  await fuzz(page, () => dialog.getByLabel("Repository URL", { exact: true }), async () => {
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
  });
  // The scan button never enables for a hostile value.
  await dialog.getByLabel("Repository URL", { exact: true }).fill(XSS[0]);
  await expect(dialog.getByRole("button", { name: "Scan", exact: true })).toBeDisabled();
});

test("XSS: history, security center, final report and My Repos filters", async ({ page }) => {
  await gotoSignedIn(page, "/history");
  await fuzz(page, () => page.getByLabel("Search repo, branch or commit", { exact: true }));
  await page.goto("/security");
  await fuzz(page, () => page.getByLabel("Filter by type, file, CWE", { exact: true }));
  await page.goto("/reports/repo_docs");
  await fuzz(page, () => page.getByLabel("Filter findings", { exact: true }));
  await page.goto("/home");
  await page.getByRole("button", { name: "Add repository" }).click();
  await fuzz(page, () => page.getByLabel("Search repositories", { exact: true }));
});

test("XSS: command palette and shortcuts search", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
  await page.keyboard.press(`${MOD}+k`);
  await fuzz(page, () => page.getByRole("combobox").or(page.locator("[cmdk-input]")).first(), async () => {
    await page.keyboard.press("Enter");
    if (!(await page.getByRole("dialog", { name: "Command palette" }).isVisible())) await page.keyboard.press(`${MOD}+k`);
  });
  await page.keyboard.press("Escape");
  await page.keyboard.press(`${MOD}+/`);
  await fuzz(page, () => page.getByLabel("Search shortcuts", { exact: true }).locator("visible=true"));
});

test("XSS: workspace chat, explorer and problems filters", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: "Filter files" }).click();
  await fuzz(page, () => page.getByRole("textbox", { name: "Filter files" }));
  await page.getByRole("tab", { name: /^Problems/ }).click();
  await fuzz(page, () => page.getByLabel("Filter problems", { exact: true }));

  await page.getByRole("tab", { name: /^Chat/ }).click();
  const chat = page.getByLabel("Message CodeVision", { exact: true });
  for (const payload of XSS.slice(0, 4)) {
    await chat.fill(payload);
    await chat.press("Enter");
    await expect(page.getByText(payload, { exact: true }).first()).toBeVisible(); // shown as text
    await assertInert(page);
  }
  // Rapid double-send: no duplicate React keys (the fixture fails on the warning).
  await chat.fill("first");
  await chat.press("Enter");
  await chat.fill("second");
  await chat.press("Enter");
  await page.waitForTimeout(1500);

});

test("XSS: 404 path containing markup is shown as text", async ({ page }) => {
  await gotoSignedIn(page, `/<img src=x onerror=window.__xss=1>/<script>window.__xss=1</script>`);
  await expect(page.getByRole("heading", { level: 1, name: "This page took a wrong branch." })).toBeVisible();
  // Shown percent-encoded, exactly as the browser requested it.
  await expect(page.locator("p", { hasText: "Requested path:" })).toContainText("/%3Cimg%20src=x");
  await page.waitForTimeout(2500); // the typed-in motif lines render too
  await assertInert(page);
  await expect(page).toHaveTitle("Page not found · CodeVision");
});

test("links built from pasted input only point at https://github.com/", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("tab", { name: "Paste Any Repo" }).click();
  await dialog.getByLabel("Repository URL", { exact: true }).fill("HTTP://WWW.GITHUB.COM/acme-labs/shopfront.git/?tab=x#y");
  await allowScan(dialog);
  await dialog.getByRole("button", { name: "Scan", exact: true }).click();
  await expect(page.getByText("Added acme-labs/shopfront to the queue")).toBeVisible();
  for (const path of ["/home", "/repo/repo_acme_labs_shopfront", "/security"]) {
    await page.goto(path);
    await page.waitForTimeout(800);
    const bad = await page.$$eval("a[href]", (as) =>
      as.map((a) => a.getAttribute("href")!).filter((h) => /^[a-z]+:/i.test(h) && !h.startsWith("https://github.com/") && !h.startsWith("mailto:")),
    );
    expect(bad, `external links on ${path}`).toEqual([]);
  }
});

test.describe("URL validator messages", () => {
  const CASES: [string, RegExp | "valid"][] = [
    ["https://github.com/northwind-labs", /organization, not a repository/],
    ["https://github.com/northwind-labs/", /organization, not a repository/],
    ["https://github.com/northwind-labs/docs-portal.git", "valid"],
    ["HTTPS://GITHUB.COM/northwind-labs/docs-portal/", "valid"],
    ["https://github.com/northwind-labs/docs-portal?tab=readme-ov-file", "valid"],
    ["https://gitlab.com/acme/api", /gitlab\.com isn't supported/],
    ["https://github.com.evil.io/acme/api", /github\.com\.evil\.io isn't supported/],
    ["https://github.com@evil.io/acme/api", /evil\.io isn't supported/],
    ["https://raw.githubusercontent.com/acme/api/main/README.md", /githubusercontent\.com isn't supported/],
    ["http://140.82.112.3/acme/api", /140\.82\.112\.3 isn't supported/],
    ["https://ghp_abc123@github.com/acme/api", /Remove the credentials/],
    ["github.com/acme/orders api", /can't contain spaces/],
    ["orders-api", /Paste the full repository link/],
    ["javascript:alert(1)", /isn't a valid URL|full repository link/],
  ];
  test("each input gets its specific message", async ({ page }) => {
    await gotoSignedIn(page, "/home");
    await page.getByRole("button", { name: "Add repository" }).click();
    const dialog = page.getByRole("dialog", { name: "Add repository" });
    await dialog.getByRole("tab", { name: "Paste Any Repo" }).click();
    const box = dialog.getByLabel("Repository URL", { exact: true });
    for (const [input, want] of CASES) {
      await box.fill(input);
      if (want === "valid") await expect(dialog.getByText("Valid", { exact: true }), input).toBeVisible();
      else await expect(dialog.getByText(want).first(), input).toBeVisible();
    }
  });
});

// ── Auth & storage tampering ─────────────────────────────────

const GARBAGE_SESSIONS = ["{", "null", "42", '"admin"', "[]", "{}", '{"id":"x"}', '{"id":1,"name":"x","login":"x","provider":"github","githubConnected":true,"onboarded":true}', '{"id":"x","name":"x","login":"x","provider":"evil","githubConnected":true,"onboarded":true}'];

test("tampered session values never grant access or crash", async ({ page }) => {
  for (const value of GARBAGE_SESSIONS) {
    await page.goto("/login");
    await page.evaluate((v) => sessionStorage.setItem("cv-session", v), value);
    await page.goto("/home");
    await page.waitForURL(/\/login$/, { timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Sign in with GitHub" }), value).toBeVisible();
  }
});

test("garbage theme/settings in localStorage fall back to defaults", async ({ page }) => {
  await page.goto("/login");
  await page.evaluate(() => {
    localStorage.setItem("cv-theme", "<script>x</script>");
    localStorage.setItem("cv-settings", "{not json");
    localStorage.setItem("cv-reduce-motion", "maybe");
  });
  await gotoSignedIn(page, "/settings?section=appearance");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  // Dark is the default and has no data-theme attribute.
  expect(await page.locator("html").getAttribute("data-theme")).toBeNull();

  await page.evaluate(() => localStorage.setItem("cv-settings", JSON.stringify({ state: { editorFontSize: "huge", theme: 7, notify: null }, version: 0 })));
  await page.goto("/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();
  await page.goto("/settings?section=appearance");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
});

test("no open redirects from login or the OAuth callback", async ({ page }) => {
  for (const path of [
    "/login?next=https://evil.example",
    "/login?redirect=//evil.example",
    "/auth/callback?provider=javascript:alert(1)",
    "/auth/callback?provider=github&next=https://evil.example",
    "/auth/callback?provider=//evil.example",
  ]) {
    await page.goto(path);
    await page.waitForTimeout(3500);
    expect(new URL(page.url()).host, path).toBe("localhost:3100");
  }
});

test("login error param is allow-listed, not reflected", async ({ page }) => {
  await page.goto("/login?error=<img src=x onerror=window.__xss=1>");
  await expect(page.getByRole("button", { name: "Sign in with GitHub" })).toBeVisible();
  await assertInert(page);
  await expect(page.getByText("<img", { exact: false })).toHaveCount(0);
});
