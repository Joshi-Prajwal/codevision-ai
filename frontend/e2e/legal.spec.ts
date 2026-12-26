import { readFile } from "node:fs/promises";
import { test, expect, gotoSignedIn, seedSession, USER } from "./fixtures";

const PAGES = [
  ["/legal/terms", "Terms of Service"],
  ["/legal/privacy", "Privacy Policy"],
  ["/legal/acceptable-use", "Acceptable Use Policy"],
  ["/legal/security", "Security"],
] as const;
const CONTACT = "https://github.com/Joshi-Prajwal/codevision-ai/issues";
// None of this may appear: no named laws, no compliance or legal-review claims, no template text or placeholders.
const FORBIDDEN = /DPDP|GDPR|CCPA|CPRA|Information Technology Act|Data Protection|compliant|compliance|certif|lawyer|legal advice|template|placeholder|review before launch|\[[A-Z][a-z]+ [a-z]+/i;

test("each legal page is finished: dated, versioned, linked, with the project note, and fits a 390px screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [path, title] of PAGES) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.getByText(/^Last updated 8 October 2026 · Terms version 1\.1$/)).toBeVisible();
    await expect(page.getByText("CodeVision.ai is an open-source project in prototype stage.", { exact: true })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Legal" });
    await expect(nav.getByRole("link")).toHaveCount(5); // the four pages and the contact
    await expect(nav.getByRole("link", { name: /Contact/ })).toHaveAttribute("href", CONTACT);
    await expect(page.locator("main a[href*='licen']")).toHaveCount(0);
    expect(await page.locator("main").innerText()).not.toMatch(FORBIDDEN);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${path} scrolls sideways`).toBeLessThanOrEqual(0);
  }
  await page.goto("/legal/privacy");
  await expect(page.getByText(/encrypted at rest/).first()).toBeVisible();
  await expect(page.locator("main").getByRole("link", { name: /GitHub issues page/ })).toHaveAttribute("href", CONTACT);
});

test("the old Licenses page is gone: the normal 404, and no link to it anywhere", async ({ page }) => {
  const res = await page.goto("/legal/licenses");
  expect(res?.status()).toBe(404);
  await expect(page).toHaveTitle("Page not found · CodeVision");
  await page.goto("/login");
  await expect(page.getByRole("link", { name: /Licen/ })).toHaveCount(0);
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("contentinfo").getByRole("link", { name: /Licen/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Help" }).click();
  await expect(page.getByRole("menuitem", { name: "Take the tour" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Licen/ })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Privacy Policy" })).toBeVisible();
});

test("the sign-in screen and the app footer link to the legal pages", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("navigation", { name: "Legal" }).getByRole("link", { name: "Privacy" }).click();
  await expect(page).toHaveURL(/\/legal\/privacy$/);
  await gotoSignedIn(page, "/home");
  await page.getByRole("contentinfo").getByRole("link", { name: "Terms" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Terms of Service" })).toBeVisible();
});

test("the Terms are accepted before the app opens, and only once", async ({ page }) => {
  await seedSession(page, { terms: { current: "1.1", accepted: null } } as Partial<typeof USER>);
  await page.goto("/home");
  const accept = page.getByRole("button", { name: "Accept and continue" });
  await expect(page.getByRole("heading", { name: "Before you start" })).toBeVisible();
  await expect(accept).toBeDisabled();
  await page.getByRole("checkbox", { name: /I accept the Terms of Service/ }).check();
  await accept.click();
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();
});

test("Export my data downloads JSON with no token", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=security");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export my data" }).click()]);
  const text = await readFile((await download.path())!, "utf8");
  const data = JSON.parse(text);
  expect(data.note).toMatch(/Sample data/);
  expect(data.repositories.length).toBeGreaterThan(0);
  expect(text).not.toMatch(/gh[pousr]_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|"\w*token\w*"\s*:/i);
});

test("the delete dialog says what goes and what GitHub keeps, needs the phrase, and Cancel keeps everything", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=security");
  await page.getByRole("button", { name: "Delete my account" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete your account and all its data?" });
  await expect(dialog.getByText("branches and pull requests CodeVision opened on GitHub")).toBeVisible();
  const go = dialog.getByRole("button", { name: "Delete everything" });
  await expect(go).toBeDisabled();
  await dialog.getByLabel(/Type delete my account to confirm/).fill("delete my acc");
  await expect(go).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { level: 2, name: "Security" })).toBeVisible();
  // Mock mode: deleting signs out of the sample session.
  await page.getByRole("button", { name: "Delete my account" }).click();
  await dialog.getByLabel(/Type delete my account to confirm/).fill("delete my account");
  await go.click();
  await expect(page).toHaveURL(/\/login/);
});
