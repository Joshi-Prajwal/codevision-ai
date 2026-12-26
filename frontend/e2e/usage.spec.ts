import { test, expect, gotoSignedIn } from "./fixtures";

// Settings → Usage on mock data: the sample numbers say they are samples, every state is honest (loading, empty, error with
// Retry), the charts have a table view, and no model or provider is ever named.

const PROVIDER_NAMES = /nvidia|openrouter|gemini|groq|openai|ollama|kimi|qwen|llama|mistral|claude|anthropic|nemotron|api key/i;

test("usage shows sample numbers, marked as samples, and names no provider", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=usage");
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByRole("heading", { level: 2, name: "Usage" })).toBeVisible();
  await expect(panel.getByText("Sample data", { exact: true })).toBeVisible();
  await expect(panel.getByText("Scans, last 30 days")).toBeVisible();
  await expect(panel.getByText("56", { exact: true })).toBeVisible();
  await expect(panel.getByText("3m 35s")).toBeVisible();
  await expect(panel.getByText("7.4%")).toBeVisible();
  await expect(panel.getByText("1 queued · 1 running")).toBeVisible();
  await expect(panel.getByRole("img", { name: /Scans per day/ })).toBeVisible();
  await expect(panel.getByRole("img", { name: /Cloud tokens per day/ })).toBeVisible();
  await expect(panel.getByRole("img", { name: /Local tokens per day/ })).toBeVisible();
  await expect(panel.getByText("Pull request open")).toBeVisible();
  await expect(panel.getByText("Not set up")).toBeVisible(); // the sample health: no local model
  await expect(panel.getByText("keys available 2 of 3")).toBeVisible(); // by kind only, never a provider or a key
  await expect(panel.getByText("no keys configured")).toBeVisible();
  await expect(panel.getByText("no cloud limit")).toBeVisible(); // local tokens count against nothing
  expect(await panel.innerText()).not.toMatch(PROVIDER_NAMES);

  // The numbers behind a chart, as a table.
  await panel.getByText("Show as a table").first().click();
  await expect(panel.getByRole("table").first().getByRole("row")).toHaveCount(1 + 22); // header + the 22 days with scans
});

test("usage of an empty account says there is nothing yet, with no made-up numbers", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=usage&state=empty");
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByText("No scans in the last 30 days.")).toBeVisible();
  await expect(panel.getByText("No completed scans yet, so there is nothing to count.")).toBeVisible();
  await expect(panel.getByText("No fixes suggested yet.")).toBeVisible();
  await expect(panel.getByText(/Nothing counted yet\./)).toBeVisible();
  await expect(panel.getByText("—").first()).toBeVisible(); // no average, no rates
  await expect(panel.getByRole("img")).toHaveCount(0);
});

test("usage loading shows a busy region; an error offers Retry, which recovers", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=usage&state=loading");
  await expect(page.getByRole("status", { name: "Loading Usage" })).toHaveAttribute("aria-busy", "true");

  await gotoSignedIn(page, "/settings?section=usage&state=error");
  const alert = page.getByRole("alert").filter({ hasText: "Couldn't load your usage" });
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: /Retry|Try again/ }).click();
  await expect(page.getByRole("tabpanel").getByText("Scans, last 30 days")).toBeVisible();
});

test("the Usage tab is reachable from the Settings sections by keyboard", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=notifications");
  await page.getByRole("tab", { name: "Notifications" }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/section=usage/);
});
