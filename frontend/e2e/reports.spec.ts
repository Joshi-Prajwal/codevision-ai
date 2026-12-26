import { readFile } from "node:fs/promises";
import { test, expect, gotoSignedIn } from "./fixtures";

// The report built from stored data, history with its trend, compare, and the export buttons, in mock mode (sample data).

test("the stored-data report shows what the scan covered and what it did not, and says it is a sample", async ({ page }) => {
  await gotoSignedIn(page, "/reports/repo_docs?view=stored");
  await expect(page.getByRole("heading", { level: 1, name: "northwind-labs/docs-portal" })).toBeVisible();
  await expect(page.getByText("Sample data", { exact: true })).toBeVisible();
  await expect(page.getByText(/engines that ran: Code review \+ Security engine/)).toBeVisible();
  await expect(page.getByText("Built from stored data")).toBeVisible();
  for (const name of ["Health score", "Open findings", "Files with the most findings", "Fix activity", "Timings", "Not reviewed", "All findings"]) {
    await expect(page.getByRole("heading", { name })).toBeVisible();
  }
  // Honest: the not-reviewed section lists what was skipped, and the section says it is incomplete.
  await expect(page.getByText("Skipped: too large for one review:")).toBeVisible();
  await expect(page.getByText("Incomplete", { exact: true })).toBeVisible();
  await expect(page.getByText(/None of these count in the open findings/)).toBeVisible();
  // The findings table filters.
  const filter = page.getByLabel("Filter findings", { exact: true });
  await filter.fill("traversal");
  await expect(page.getByRole("row", { name: /Path traversal/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /Wildcard CORS/ })).toHaveCount(0);
  await filter.fill("zzzz-nothing");
  await expect(page.getByText("No findings match the filter.")).toBeVisible();
});

test("the report's actions: regenerate, export menu, print hides the buttons", async ({ page }) => {
  await gotoSignedIn(page, "/reports/repo_docs?view=stored");
  await expect(page.getByRole("button", { name: "Regenerate" })).toBeVisible();
  await page.getByRole("button", { name: "Regenerate" }).click();
  await expect(page.getByText("Report built from stored data")).toBeVisible();
  await expect(page.getByText("No model was asked and nothing was read from GitHub.")).toBeVisible();
  await page.getByRole("button", { name: "Download PDF" }).click();
  await expect(page.getByText("The PDF is built by the server")).toBeVisible(); // mock mode says where the PDF really comes from
  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("button", { name: "Regenerate" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "All findings" })).toBeVisible();
  await page.emulateMedia({ media: "screen" });
});

test("export buttons in the report download SARIF, CSV and JSON (sample files in mock mode)", async ({ page }) => {
  await gotoSignedIn(page, "/reports/repo_docs?view=stored");
  const grab = async (item: string) => {
    await page.getByRole("button", { name: "Export findings" }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: new RegExp(item) }).click()]);
    return { name: download.suggestedFilename(), text: await readFile((await download.path())!, "utf8") };
  };
  const sarif = await grab("SARIF 2.1.0");
  expect(sarif.name).toMatch(/^codevision-northwind-labs-docs-portal-[0-9a-f]+-findings-sample\.sarif$/);
  const doc = JSON.parse(sarif.text);
  expect(doc.version).toBe("2.1.0");
  expect(doc.runs).toHaveLength(2);
  expect(doc.runs[0].tool.driver.name).toBe("CodeVision.ai Code Review");
  const results = doc.runs.flatMap((r: { results: unknown[] }) => r.results) as { level: string; locations: { physicalLocation: { region: { startLine: number } } }[]; properties: { sample: boolean } }[];
  expect(results.length).toBeGreaterThan(0);
  expect(results.every((r) => ["error", "warning", "note"].includes(r.level) && r.locations[0].physicalLocation.region.startLine >= 1 && r.properties.sample)).toBe(true);

  const csv = await grab("CSV");
  expect(csv.name).toMatch(/\.csv$/);
  expect(csv.text.split("\r\n")[0]).toBe("id,engine,evidence_tier,severity,category,title,file,status,corroborated_by");
  const json = await grab("JSON");
  expect(JSON.parse(json.text).sample).toBe(true);
});

test("history: real columns, filters, the severity trend and an export menu on each finished scan", async ({ page }) => {
  await gotoSignedIn(page, "/history");
  await expect(page.getByText("Pick a repository above to see its severity trend and to compare two of its scans.")).toBeVisible();
  await page.getByRole("button", { name: /^Repo filter/ }).click();
  await page.getByRole("menuitemradio", { name: "northwind-labs/docs-portal" }).click();
  await expect(page).toHaveURL(/\/history\?repo=repo_docs/);
  const trend = page.getByRole("img", { name: /^Open findings per scan for northwind-labs\/docs-portal: \d+ on \d{4}-\d{2}-\d{2} to \d+ on \d{4}-\d{2}-\d{2}, across \d+ scans\.$/ });
  await expect(trend).toBeVisible();
  await expect(page.getByRole("list", { name: "Severity key" })).toContainText("Critical");
  await page.getByRole("button", { name: /^Status filter/ }).click();
  await expect(page.getByRole("menuitemradio", { name: "Cancelled" })).toBeVisible();
  await page.keyboard.press("Escape");
  // Each finished scan has an export menu.
  await page.getByRole("button", { name: /^Export findings of northwind-labs\/docs-portal at / }).first().click();
  await expect(page.getByRole("menuitem", { name: /SARIF 2\.1\.0/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^CSV/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^JSON/ })).toBeVisible();
});

test("compare two scans: New, Fixed, Unchanged and Reopened, with counts and lists", async ({ page }) => {
  await gotoSignedIn(page, "/history?repo=repo_docs");
  const compare = page.getByRole("region", { name: "Compare scans" });
  await expect(compare.getByLabel("Older scan")).not.toHaveValue("");
  await expect(compare.getByLabel("Newer scan")).not.toHaveValue("");
  await compare.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(compare.getByText("Sample data (mock mode): these lists are not from a real comparison.")).toBeVisible();
  const group = compare.getByRole("group", { name: "Comparison" });
  for (const name of ["New", "Fixed", "Unchanged", "Reopened"]) await expect(group.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
  await group.getByRole("button", { name: /^Unchanged/ }).click();
  await expect(compare.getByRole("list", { name: "unchanged findings" }).getByRole("listitem").first()).toBeVisible();
  await group.getByRole("button", { name: /^Reopened/ }).click();
  await expect(compare.getByRole("list", { name: "reopened findings" })).toBeVisible();
});

test("compare needs two different scans", async ({ page }) => {
  await gotoSignedIn(page, "/history?repo=repo_docs");
  const compare = page.getByRole("region", { name: "Compare scans" });
  const older = await compare.getByLabel("Older scan").inputValue();
  await compare.getByLabel("Newer scan").selectOption(older);
  await expect(compare.getByRole("button", { name: "Compare", exact: true })).toBeDisabled();
});

test("the overview shows a Resolved panel, a baseline you can set and clear, and Re-scan / Full scan", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  await expect(page.getByRole("heading", { name: "Resolved" })).toBeVisible();
  await expect(page.getByText("Nothing is Resolved yet. A finding becomes Resolved only when a re-check of the default branch no longer finds it.")).toBeVisible();
  await expect(page.getByText("Resolved findings never count in the totals above.")).toBeVisible();
  const baseline = page.getByRole("region", { name: "Baseline" });
  await baseline.getByRole("button", { name: "Set baseline" }).click();
  await expect(page.getByText("Baseline set", { exact: true })).toBeVisible();
  await expect(baseline.getByText(/known/).first()).toBeVisible();
  await baseline.getByRole("button", { name: "Clear baseline" }).click();
  await expect(page.getByText("Baseline cleared", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Re-scan" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Full scan" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Export report" })).toBeEnabled();
});

test("a baseline makes the findings list offer New since baseline", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  await page.getByRole("region", { name: "Baseline" }).getByRole("button", { name: "Set baseline" }).click();
  await expect(page.getByText("Baseline set", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open in Workspace", exact: true }).click();
  const which = page.getByRole("group", { name: "Which findings" });
  await expect(which.getByRole("button", { name: /^New since baseline/ })).toBeVisible();
  await which.getByRole("button", { name: /^New since baseline/ }).click();
  await expect(page.getByText("Nothing new since the baseline")).toBeVisible();
});
