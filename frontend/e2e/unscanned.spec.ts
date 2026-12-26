import { test, expect, gotoSignedIn } from "./fixtures";

// A repository the server says was never scanned (mock: ?mock=unscanned, the 409 "it hasn't been scanned here yet"): the workspace,
// the Findings panel and the Problems list say so, instead of "Couldn't open this repository" and a skeleton that never ends. A
// load that really failed (?state=error) says that, with a way to ask again.

test("a repository that was never scanned says so in the workspace, the findings and the problems, and nothing keeps loading", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoSignedIn(page, "/workspace?mock=unscanned");
  const main = page.getByRole("main");
  await expect(main.getByText("Not scanned yet", { exact: true })).toBeVisible();
  await expect(main.getByText("This repository hasn't been scanned yet, so its files and findings aren't loaded.")).toBeVisible();
  await expect(page.getByRole("complementary", { name: "AI review" }).getByText("Not scanned yet", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Panel" }).getByText("Not scanned yet", { exact: true })).toBeVisible();
  await expect(page.getByText("Not scanned yet, so no files are loaded.")).toBeVisible(); // the explorer
  await expect(page.getByText("Couldn't open this repository")).toHaveCount(0);
  await expect(page.getByText("Check your connection and try again.")).toHaveCount(0);
  await expect(page.locator("[role=status][aria-busy=true]")).toHaveCount(0); // no skeleton left running
  await expect(main.getByRole("button", { name: "Check again" })).toBeVisible();
});

test("the mention picker of a repository that was never scanned says why it has nothing to offer", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoSignedIn(page, "/workspace?mock=unscanned");
  await expect(page.getByRole("main").getByText("Not scanned yet", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  const box = page.getByLabel("Message the assistant");
  await expect(box).toHaveAttribute("placeholder", "Ask anything, @ to mention, / for actions"); // the conversation has started
  await box.pressSequentially("@zzzz");
  await expect(page.getByRole("status").getByText("Nothing to mention yet: this repository hasn't been scanned.")).toBeVisible();
});

test("a load that failed says so in the findings, with Retry, and recovers", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoSignedIn(page, "/workspace?state=error");
  const panel = page.getByRole("complementary", { name: "AI review" });
  await expect(panel.getByText("Couldn't load the findings")).toBeVisible();
  await expect(page.locator("[role=status][aria-busy=true]")).toHaveCount(0); // not a skeleton for good
  await expect(page.getByText("Not scanned yet", { exact: true })).toHaveCount(0); // a failure is not "never scanned"
  await panel.getByRole("button", { name: "Retry" }).click();
  await expect(panel.getByText("Couldn't load the findings")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /SQL injection|secret|N\+1|Invoices readable/i }).first()).toBeVisible();
});
