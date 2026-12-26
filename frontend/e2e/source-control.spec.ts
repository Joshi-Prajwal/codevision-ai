import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace, focusEditor, horizontalOverflow, MOD } from "./fixtures";

// The source control view (mock mode, a labelled sample): an editor save lists the file with its diff; stage and unstage per
// file and per hunk; discard asks first; the commit asks for the developer's approval of exactly the staged changes and opens
// a sample pull request on a codevision/fix-* branch. Ctrl+Shift+G opens it, and the rail's badge counts the changed files.

async function editAndSave(page: Page) {
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.locator("[data-finding] > button").first().click();
  await focusEditor(page);
  await page.keyboard.press(`${MOD}+Home`);
  await page.keyboard.type("// reviewed\n");
  await page.keyboard.press(`${MOD}+S`);
}

test("an edit shows up as a change; stage per hunk and file, commit with approval, discard asks first", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await editAndSave(page);
  const rail = page.getByRole("navigation", { name: "Activity" });
  await expect(rail.getByRole("button", { name: "Source Control, 1 changed file" })).toBeVisible();

  await page.keyboard.press(`${MOD}+Shift+G`);
  const view = page.getByRole("region", { name: "Source control" });
  await expect(view).toBeVisible();
  await expect(view.getByRole("heading", { name: "Changes" })).toBeVisible();
  const commit = view.getByRole("button", { name: "Commit to a fix branch and open a pull request" });
  await expect(commit).toBeDisabled(); // nothing staged yet

  // Per hunk: open the file's diff and stage its one hunk.
  await view.getByRole("button", { name: /lines removed, 1 added\. Show the diff/ }).click();
  await expect(view.getByText("// reviewed").first()).toBeVisible();
  await view.getByRole("button", { name: "Stage hunk" }).click();
  await expect(view.getByRole("heading", { name: "Staged changes" })).toBeVisible();
  // Per file: unstage it all, then stage the file again.
  await view.getByRole("button", { name: /^Unstage (?!all).+/ }).click();
  await expect(view.getByRole("heading", { name: "Staged changes" })).toBeHidden();
  await view.getByRole("button", { name: /^Stage (?!all).+/ }).click();
  await expect(commit).toBeEnabled();

  const message = view.getByLabel("Commit message");
  await message.fill("Mark the file reviewed");
  await commit.click();
  const confirm = page.getByRole("dialog", { name: "Open a pull request with your staged changes?" });
  await expect(confirm).toContainText("codevision/fix-*");
  await expect(confirm).toContainText("is not touched");
  await expect(confirm).toContainText("Mark the file reviewed");
  await confirm.getByRole("button", { name: "Approve and open pull request" }).click();
  await expect(view.getByRole("status")).toContainText(/Sample: pull request #\d+ with one commit on codevision\/fix-mark-the-file-reviewed-/);
  await expect(view.getByText("No changes")).toBeVisible();
  await expect(rail.getByRole("button", { name: "Source Control", exact: true })).toBeVisible();

  // Discard asks first, and Cancel keeps the change.
  await page.keyboard.press(`${MOD}+Shift+G`); // closes the view
  await expect(view).toBeHidden();
  await editAndSave(page);
  await rail.getByRole("button", { name: "Source Control, 1 changed file" }).click();
  await view.getByRole("button", { name: /^Discard changes to / }).click();
  const ask = page.getByRole("dialog", { name: /^Discard changes to / });
  await expect(ask).toContainText("can't be undone");
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(view.getByRole("heading", { name: "Changes" })).toBeVisible();
  await view.getByRole("button", { name: /^Discard changes to / }).click();
  await ask.getByRole("button", { name: "Discard" }).click();
  await expect(view.getByText("No changes")).toBeVisible();
});

test("the source control view works from the keyboard alone", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await editAndSave(page);
  await page.keyboard.press(`${MOD}+Shift+G`);
  const view = page.getByRole("region", { name: "Source control" });
  const stageAll = view.getByRole("button", { name: "Stage all" });
  await stageAll.focus();
  await page.keyboard.press("Enter");
  const commit = view.getByRole("button", { name: "Commit to a fix branch and open a pull request" });
  await expect(commit).toBeEnabled();
  await commit.focus();
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("dialog", { name: "Open a pull request with your staged changes?" });
  await expect(confirm.getByRole("button", { name: "Approve and open pull request" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeHidden();
  await expect(commit).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(view.getByRole("status")).toContainText("Sample: pull request #");
});

for (const theme of ["dark", "light"] as const) {
  test(`the source control view passes axe and fits 390 px (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await gotoSignedIn(page, "/workspace");
    await openRepoInWorkspace(page, /invoice-service/);
    await editAndSave(page);
    const view = page.getByRole("region", { name: "Source control" });
    // Desktop: in the sidebar. Phone: a drawer beside the rail (the window narrows first, then the view opens).
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await page.waitForTimeout(300);
      if (!(await view.isVisible())) await page.keyboard.press(`${MOD}+Shift+G`);
      await view.getByRole("button", { name: /Show the diff/ }).click();
      await expect(view.getByRole("button", { name: "Stage hunk" })).toBeVisible();
      await page.waitForTimeout(300);
      const { violations } = await new AxeBuilder({ page }).include('[aria-label="Source control"]').analyze();
      const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(bad, bad.join("\n")).toEqual([]);
      expect(await horizontalOverflow(page)).toBe(0);
      await expect(view.getByRole("button", { name: "Commit to a fix branch and open a pull request" })).toBeInViewport();
      await page.keyboard.press(`${MOD}+Shift+G`);
      await expect(view).toBeHidden();
    }
  });
}
