import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// A rule that matched a finding an engine reported is shown on that finding ("Confirmed by rule", "Also matched by rule
// <id>"), never as a second finding, and never changes its evidence tier. Every view counts it once.

const aiPanelTotal = async (page: Page) => Number((await page.getByRole("radiogroup", { name: /severity/i }).getByRole("radio").first().innerText()).match(/\d+/)![0]);
const problemsTotal = async (page: Page) => Number((await page.getByText(/^\d+ problems$/).first().innerText()).match(/\d+/)![0]);

test("a confirmed finding shows the matching rule, keeps its tier, and is counted once in Problems and the AI panel", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  const problems = page.getByRole("list", { name: "Problems" });
  const row = problems.getByRole("button", { name: /SQL injection via f-string query/ });
  await expect(row.getByText("Confirmed by rule")).toBeVisible();
  await expect(row.getByText("Validated")).toBeVisible(); // its own tier, not "Deterministic"
  await row.click();
  const rules = page.getByRole("list", { name: "Matching rules" });
  await expect(rules).toContainText("Also matched by rule py-sql-string");
  await expect(rules).toContainText("CWE-89");
  // One row per finding: the rule never shows up as a second "SQL built from strings" problem.
  await expect(problems.getByRole("button", { name: /SQL built from strings/ })).toHaveCount(0);
  await expect.poll(async () => (await problemsTotal(page)) - (await aiPanelTotal(page))).toBe(0);
});

test("the overview, Problems and the AI panel give one number for a finished scan", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  const overview = Number((await page.locator("#sev-title").locator("xpath=..").getByText(/\d+ findings/).innerText()).match(/\d+/)![0]);
  await page.getByRole("button", { name: "Open in Workspace", exact: true }).first().click();
  await expect.poll(() => problemsTotal(page)).toBe(overview);
  await expect.poll(() => aiPanelTotal(page)).toBe(overview);
});

test("the sample exports carry the matching rule ids", async ({ page }) => {
  await gotoSignedIn(page, "/reports/repo_billing?view=stored");
  for (const format of ["CSV", "JSON", "SARIF"]) {
    await page.getByRole("button", { name: "Export findings" }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: new RegExp(format) }).click()]);
    const text = await readFile((await download.path())!, "utf8");
    expect(text, format).toContain("py-sql-string");
    expect(text, format).toMatch(format === "CSV" ? /corroborated_by/ : /corroboratedBy/);
  }
});
