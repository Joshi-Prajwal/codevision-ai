import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// The interface claims a sandbox only when scans can run in one. ?mock=no-sandbox is a server that always uses the built-in
// analysis (ANALYSIS_ENGINE=builtin), ?mock=sandbox-down one whose engine containers can't run right now.

const MODES = [
  { name: "sandbox", query: "", word: "Sandbox isolated", engine: /^CodeVision Engine: ready/, notice: "it never runs outside the sandbox", point: "isolated sandboxes", security: "a sandboxed agent that tries to prove issues", note: 1 },
  { name: "built-in analysis", query: "?mock=no-sandbox", word: "Read-only analysis", engine: /^CodeVision Engine: ready.*built-in analysis/, notice: "nothing in it is run", point: "only read the code, without a sandbox", security: "Nothing is run or proven", note: 0 },
  { name: "sandbox not available", query: "?mock=sandbox-down", word: "Read-only analysis", engine: /^CodeVision Engine: limited/, notice: "nothing in it is run", point: "The sandbox isn't available right now", security: "Nothing is run or proven", note: 0 },
];

for (const m of MODES) {
  test(`the status bar, the trust chip and the notice say how code is treated: ${m.name}`, async ({ page }) => {
    await gotoSignedIn(page, `/workspace${m.query}`, {}, { noticeUnread: true });
    await openRepoInWorkspace(page, /invoice-service/);
    const footer = page.locator("footer:has(nav[aria-label='Legal'])");
    await expect(footer.getByText(m.word, { exact: true })).toBeVisible();
    await expect(footer.getByRole("button", { name: m.engine })).toBeVisible();
    await expect(page.getByRole("region", { name: "Untrusted repository" })).toContainText(m.notice);
    await page.getByRole("banner").getByRole("button", { name: new RegExp(`^${m.word}, `) }).click();
    await expect(page.getByRole("dialog", { name: "This repository's code is untrusted" })).toContainText(m.point);
    if (m.note === 0) await expect(page.getByText(/Sandbox isolated|isolated sandboxes|isolated containers/)).toHaveCount(0);
  });

  test(`the scan dialog says what Security does: ${m.name}`, async ({ page }) => {
    await gotoSignedIn(page, `/repo/repo_docs${m.query}`);
    await page.getByRole("button", { name: "Re-scan" }).click();
    const dialog = page.getByRole("dialog", { name: /Re-scan/ });
    const security = dialog.getByRole("radio", { name: "Code Review + Security" });
    await security.check();
    await expect(security).toHaveAccessibleDescription(new RegExp(m.security));
    await expect(dialog.getByText(/takes large requests/)).toHaveCount(m.note);
    if (m.note === 0) await expect(dialog).not.toContainText(/sandboxed|prove issues/);
  });
}
