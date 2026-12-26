import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// The workbench follows GitHub. The regression below is the bug as it was reported: a pull request merged, the head moved, the file
// changed, and the freshness bar said "up to date" while the commit chip, the status bar and the open file still showed the old commit.

const PATH = "app/services/invoice_query.py";
const OLD = "a3f9c21";
const NEW = "3ba6b77";
const BEFORE = `query = f"SELECT * FROM invoices WHERE customer_id = '{customer_id}' AND status = '{status}'"`;
const AFTER = `query = "SELECT * FROM invoices WHERE customer_id = %s AND status = %s"`;

async function openFileOfFirstFinding(page: import("@playwright/test").Page) {
  // Tall enough that the whole file stays on screen even with a banner above it: the editor draws only the lines in view, so what a test
  // reads is then the file, not the part a layout change happened to leave visible.
  await page.setViewportSize({ width: 1440, height: 1500 });
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  const explorer = page.getByRole("complementary", { name: "Explorer" });
  const file = explorer.getByRole("button", { name: /^invoice_query\.py/ });
  await expect(explorer.getByRole("button", { name: "app", exact: true })).toBeVisible(); // the tree has rendered
  if (!(await file.isVisible())) await explorer.getByRole("button", { name: "services", exact: true }).click(); // (the folder's state is remembered in the browser)
  await file.click();
  await expect(page.getByRole("tab", { name: "invoice_query.py", selected: true })).toBeVisible();
  await expect(page.locator(".monaco-editor .view-lines").first()).toContainText("SELECT * FROM invoices");
}

test("regression: after the server moves to a new commit nothing on screen contradicts the freshness bar", async ({ page }) => {
  await openFileOfFirstFinding(page);
  const bar = page.locator("div.shrink-0").filter({ hasText: "on GitHub now" }).first();
  const chip = (sha: string) => page.getByRole("button", { name: new RegExp(`branch main at ${sha}\. Switch repository`) });
  await expect(chip(OLD)).toBeVisible();
  await expect(page.getByTitle(`Scanned commit ${OLD}`)).toBeVisible();
  await expect(page.locator(".monaco-editor .view-lines").first()).toContainText(`customer_id = '`);

  await page.evaluate(([path, find, replace, sha]) => window.__cvMock!.serverMovesTo("repo_billing", { sha, edits: [{ path, find, replace }] }), [PATH, BEFORE, AFTER, NEW] as const);

  // The bar already says so (this is what the reporter saw)...
  await expect(bar).toContainText(`scanned ${NEW}`);
  await expect(bar).toContainText("up to date");
  // ...so the rest of the screen has to say the same: the status bar, the commit chip, and the code itself.
  const code = page.locator(".monaco-editor .view-lines").first();
  await expect.soft(chip(NEW), "the top bar's commit chip").toBeVisible();
  await expect.soft(page.getByTitle(`Scanned commit ${NEW}`), "the status bar's commit").toBeVisible();
  await expect.soft(page.getByTitle(`Scanned commit ${OLD}`), "the status bar still shows the old commit").toHaveCount(0);
  await expect.soft(code, "the open file shows the fixed line").toContainText("customer_id = %s");
  await expect.soft(code, "the open file no longer shows the old line").not.toContainText(`customer_id = '`);
});

type Change = { sha: string; edits?: { path: string; find: string; replace: string }[]; removes?: string[]; renames?: { from: string; to: string }[] };
const moveTo = (page: import("@playwright/test").Page, change: Change) => page.evaluate((c) => window.__cvMock!.serverMovesTo("repo_billing", c), change);
const code = (page: import("@playwright/test").Page) => page.locator(".monaco-editor .view-lines").first();
const fix: Change = { sha: NEW, edits: [{ path: PATH, find: BEFORE, replace: AFTER }] };

async function makeDirty(page: import("@playwright/test").Page) {
  await code(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("# my unsaved note");
  await expect(page.getByRole("tab", { name: /invoice_query\.py/ })).toContainText("(modified)");
}

test("a file with unsaved edits is never overwritten: the banner offers Reload, Keep mine and Compare", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await makeDirty(page);
  await moveTo(page, fix);
  const banner = page.getByRole("status").filter({ hasText: "This file changed on GitHub" });
  await expect(banner).toContainText("Your unsaved edits are kept.");
  await expect(code(page)).toContainText("my unsaved note");
  await expect(code(page)).toContainText("customer_id = '"); // still the old line: nothing was overwritten
  // Compare is read-only and shows both.
  await banner.getByRole("button", { name: "Compare" }).click();
  const dialog = page.getByRole("dialog", { name: /^Compare invoice_query\.py/ });
  await expect(dialog).toContainText("my unsaved note");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // Reload takes GitHub's text (and drops the edits the person chose to drop).
  await banner.getByRole("button", { name: "Reload" }).click();
  await expect(banner).toBeHidden();
  await expect(code(page)).toContainText("customer_id = %s");
  await expect(code(page)).not.toContainText("my unsaved note");
});

test("Keep mine keeps the edits and takes GitHub's text as the base", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await makeDirty(page);
  await moveTo(page, fix);
  const banner = page.getByRole("status").filter({ hasText: "This file changed on GitHub" });
  await banner.getByRole("button", { name: "Keep mine" }).click();
  await expect(banner).toBeHidden();
  await expect(code(page)).toContainText("my unsaved note");
  await expect(page.getByRole("tab", { name: /invoice_query\.py/ })).toContainText("(modified)"); // still an edit, now on top of GitHub's text
});

test("a clean open file takes the new text in place: the tab stays, nothing blanks and the cursor line holds", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await code(page).click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const cursor = page.locator("footer").getByText(/^Ln \d+, Col \d+$/);
  await expect(cursor).toBeVisible();
  const before = (await cursor.innerText()).trim();
  await moveTo(page, fix);
  await expect(code(page)).toContainText("customer_id = %s");
  await expect(page.getByRole("tab", { name: /invoice_query\.py/ })).not.toContainText("(modified)");
  await expect(page.getByRole("tab", { name: "invoice_query.py", selected: true })).toBeVisible();
  await expect(cursor).toHaveText(before); // the cursor stays where it was
  await expect(page.getByRole("button", { name: new RegExp(`branch main at ${NEW}\. Switch repository`) })).toBeVisible();
});

test("a file GitHub removed closes its clean tab with a notice, and keeps one with unsaved edits", async ({ page }) => {
  await openFileOfFirstFinding(page);
  const explorer = page.getByRole("complementary", { name: "Explorer" });
  await explorer.getByRole("button", { name: /^invoice_query\.py/ }).dblclick(); // kept: one click on another file would replace a preview tab
  await explorer.getByRole("button", { name: /^models\.py/ }).click();
  await expect(page.getByRole("tab", { name: "models.py", selected: true })).toBeVisible();
  await page.getByRole("tab", { name: "invoice_query.py" }).click();
  await makeDirty(page);
  await moveTo(page, { sha: NEW, removes: ["app/models.py", PATH] });
  await expect(page.getByRole("tab", { name: "models.py" })).toHaveCount(0);
  await expect(page.getByText("app/models.py was deleted on GitHub")).toBeVisible();
  // The edited one stays, and says why.
  await expect(page.getByRole("tab", { name: /invoice_query\.py/ })).toBeVisible();
  const banner = page.getByRole("status").filter({ hasText: "was deleted on GitHub. Your unsaved edits are kept." });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button", { name: "Compare" })).toHaveCount(0);
  await banner.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("tab", { name: /invoice_query\.py/ })).toHaveCount(0);
});

test("the freshness bar says 'Updated to' for a moment, in a polite line, and then goes quiet", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await moveTo(page, fix);
  const line = page.locator("[aria-live=polite]").filter({ hasText: `Updated to ${NEW}` });
  await expect(line).toBeVisible();
  await expect(line).toBeHidden({ timeout: 12_000 });
});

test("the bar never says up to date while the screen is behind GitHub", async ({ page }) => {
  await openFileOfFirstFinding(page);
  // The sample repository starts two commits behind: the bar and the status bar say so, and neither says "up to date".
  const bar = page.getByRole("status").filter({ hasText: "You are viewing the scan of" });
  await expect(bar).toBeVisible();
  await expect(page.getByText("up to date")).toHaveCount(0);
  await expect(page.getByText("Up to date")).toHaveCount(0);
});

// ── Following GitHub: the head moves on GitHub, and the screen follows with no click ────────────────────────────────────────────────────

type Page = import("@playwright/test").Page;
const advance = (page: Page, change: Change) => page.evaluate((c) => window.__cvMock!.advanceRemote("repo_billing", c), change);
const network = (page: Page, state: "ok" | "offline" | "rate_limited" | "reconnect") => page.evaluate((s) => window.__cvMock!.setNetwork("repo_billing", s), state);
const calls = (page: Page) => page.evaluate(() => window.__cvMock!.calls());
const chipOf = (page: Page, sha: string) => page.getByRole("button", { name: new RegExp(`branch main at ${sha}\\. Switch repository`) });
const hasBar = (page: Page) => page.locator("div.shrink-0").filter({ hasText: /scanned [0-9a-f]{7}/ }).first(); // (GitHub's head is not shown while GitHub can't be reached)

async function visibility(page: Page, state: "hidden" | "visible") {
  await page.evaluate((s) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("a merge on GitHub: the chip, the status bar, the open file and the bar follow by themselves, with no scan and no click", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await page.evaluate(() => window.__cvMock!.noLatency(true)); // the sample's own sleeps are not the app's work
  await advance(page, fix);
  await expect(chipOf(page, NEW)).toBeVisible();
  await expect(page.getByTitle(`Scanned commit ${NEW}`)).toBeVisible();
  await expect(code(page)).toContainText("customer_id = %s");
  await expect(hasBar(page)).toContainText("Following · up to date");
  await expect(page.locator("[aria-live=polite]").filter({ hasText: `Updated to ${NEW}` })).toBeVisible();
  expect((await calls(page)).sync).toBe(1); // one sync moved the sample server's copy: nothing else asked for it
  const took = await page.evaluate(() => window.__cvMock!.appliedMs("repo_billing"));
  expect(took, `from the event to the new commit applied, with no network time: ${took} ms`).toBeLessThan(300);
  // No scan was queued for it.
  await expect(page.getByRole("status").filter({ hasText: "Updating to the latest commit" })).toHaveCount(0);
});

test("the Refresh button gives exactly the result the automatic path gives", async ({ page, context }) => {
  const settle = async (p: Page) => ({
    chip: await chipOf(p, NEW).count(),
    status: await p.getByTitle(`Scanned commit ${NEW}`).count(),
    code: (await code(p).innerText()).replace(/\s+/g, " "),
    bar: (await hasBar(p).innerText()).replace(/checked \d\d:\d\d/, "").replace(/Updated to \w+/, "").replace(/\s+/g, " ").trim(),
    tab: await p.getByRole("tab", { name: "invoice_query.py", selected: true }).count(),
  });
  await openFileOfFirstFinding(page);
  await advance(page, fix);
  await expect(chipOf(page, NEW)).toBeVisible();
  const automatic = await settle(page);

  const other = await context.newPage();
  await openFileOfFirstFinding(other);
  await other.evaluate((c) => window.__cvMock!.advanceRemote("repo_billing", c, { silent: true }), fix); // GitHub moved, and the app was not told
  await expect(chipOf(other, OLD)).toBeVisible();
  await other.getByRole("button", { name: "Check GitHub for new commits" }).click();
  await expect(chipOf(other, NEW)).toBeVisible();
  const manual = await settle(other);
  expect(manual).toEqual(automatic);
  await other.close();
});

test("a pinned commit never moves; the pill says a newer one exists and Go to latest follows it", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await page.getByRole("button", { name: "Pin this commit" }).click();
  await advance(page, fix);
  const pill = page.getByRole("button", { name: "Newer commit available · Go to latest" });
  await expect(pill).toBeVisible();
  await expect(chipOf(page, OLD)).toBeVisible();
  await expect(code(page)).toContainText("customer_id = '"); // still the old text
  await expect(hasBar(page)).not.toContainText("up to date");
  expect((await calls(page)).sync).toBe(0); // the server's copy was not asked to move
  await pill.click();
  await expect(chipOf(page, NEW)).toBeVisible();
  await expect(code(page)).toContainText("customer_id = %s");
  await expect(pill).toBeHidden();
  await expect(page.getByRole("button", { name: "Pin this commit" })).toBeVisible();
});

test("a pinned tab's manual Refresh learns where GitHub is and still does not move the view", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await page.getByRole("button", { name: "Pin this commit" }).click();
  await page.evaluate((c) => window.__cvMock!.advanceRemote("repo_billing", c, { silent: true }), fix);
  await page.getByRole("button", { name: "Check GitHub for new commits" }).click();
  await expect(page.getByRole("button", { name: "Newer commit available · Go to latest" })).toBeVisible();
  await expect(chipOf(page, OLD)).toBeVisible();
});

test("a hidden tab stops being watched, and when it returns one check is made, not a burst", async ({ page }) => {
  await openFileOfFirstFinding(page);
  const before = await calls(page);
  expect(before.sent[0]).toMatchObject({ type: "watch", branch: "main", visible: true });
  await visibility(page, "hidden");
  await advance(page, { sha: NEW }); // GitHub moves while the tab is hidden: the sample app is told, as the watcher would when it returns
  expect((await calls(page)).sent.at(-1)).toEqual({ type: "visible", visible: false });
  await visibility(page, "visible");
  expect((await calls(page)).sent.at(-1)).toEqual({ type: "visible", visible: true });
  await expect(chipOf(page, NEW)).toBeVisible();
  const after = await calls(page);
  expect(after.burst).toBe(0);
  expect(after.check).toBe(0);
  expect(after.sync - before.sync).toBeLessThanOrEqual(2); // the event's own sync, and the one the returning tab made when no socket is open
});

test("rate limited, offline and reconnect are said as they are, never as up to date, and recovery follows", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await network(page, "rate_limited");
  await expect(hasBar(page)).toContainText(/Rate limited, retrying at \d\d:\d\d/);
  await expect(page.getByTitle(/GitHub is limiting requests/)).toBeVisible();
  await expect(page.getByText("up to date")).toHaveCount(0);
  await network(page, "offline");
  await expect(hasBar(page)).toContainText("Offline");
  await expect(page.getByText("up to date")).toHaveCount(0);
  await network(page, "reconnect");
  await expect(hasBar(page)).toContainText("GitHub needs reconnecting");
  await network(page, "ok");
  await expect(hasBar(page)).not.toContainText(/Offline|Rate limited|reconnecting/);
  await advance(page, fix);
  await expect(chipOf(page, NEW)).toBeVisible(); // and it follows again
});

test("while GitHub can't be reached, the view does not move and nothing is claimed", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await page.evaluate(() => window.__cvMock!.setNetwork("repo_billing", "offline"));
  await advance(page, fix);
  await expect(chipOf(page, OLD)).toBeVisible();
  await expect(code(page)).toContainText("customer_id = '");
  await expect(hasBar(page)).toContainText("Offline");
});

test("a finding whose file changed after its scan says so, and one in an untouched file does not", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await advance(page, fix);
  await expect(chipOf(page, NEW)).toBeVisible();
  await page.getByRole("tab", { name: /^Findings/ }).click();
  const moved = page.locator("[data-finding]").filter({ hasText: "invoice_query.py" }).first();
  await moved.locator("> button").click();
  await expect(moved.getByText("From an earlier commit")).toBeVisible();
  const untouched = page.locator("[data-finding]").filter({ hasText: "tokens.py" }).first();
  await untouched.locator("> button").click();
  await expect(untouched.getByRole("button", { expanded: true })).toBeVisible();
  await expect(untouched.getByText("From an earlier commit")).toHaveCount(0);
  expect(await moved.getByText("AI suggestion").count() + (await moved.getByText("Deterministic").count()) + (await moved.getByText("Validated").count())).toBeGreaterThan(0); // its evidence tier is untouched
});

test("a file GitHub renamed: the clean tab follows its new name and a file with edits keeps its own", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await advance(page, { sha: NEW, renames: [{ from: PATH, to: "app/services/invoice_lookup.py" }] });
  await expect(page.getByRole("tab", { name: "invoice_lookup.py", selected: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "invoice_query.py" })).toHaveCount(0);
  await expect(code(page)).toContainText("SELECT * FROM invoices");
});

test("a renamed file with unsaved edits is kept and says its old name is gone", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await makeDirty(page);
  await advance(page, { sha: NEW, renames: [{ from: PATH, to: "app/services/invoice_lookup.py" }] });
  await expect(page.getByRole("status").filter({ hasText: "was deleted on GitHub. Your unsaved edits are kept." })).toBeVisible();
  await expect(code(page)).toContainText("my unsaved note");
});

test("Source Control says its base changed on GitHub, and keeps every edit", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await makeDirty(page);
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("tab", { name: /invoice_query\.py/ })).not.toContainText("(modified)"); // saved: the edits are in Source Control now
  await advance(page, { sha: NEW, edits: [{ path: "app/db.py", find: "import", replace: "import" }] });
  await expect(chipOf(page, NEW)).toBeVisible();
  await page.getByRole("button", { name: "Source Control" }).click();
  const note = page.getByRole("status").filter({ hasText: "Base changed on GitHub" });
  await expect(note).toContainText(OLD);
  await expect(note).toContainText(NEW);
  await expect(note).toContainText("Nothing was changed or dropped");
});

test("while a scan runs nothing is moved under it, and the screen follows when the scan ends", async ({ page }) => {
  await openFileOfFirstFinding(page);
  await page.evaluate(() => window.__cvMock!.setBusy(true));
  await advance(page, fix);
  await expect.poll(async () => (await calls(page)).sync).toBe(1); // it asked, and was told a scan is running
  await expect(chipOf(page, OLD)).toBeVisible();
  await expect(code(page)).toContainText("customer_id = '");
  await page.evaluate(() => window.__cvMock!.setBusy(false));
  await moveTo(page, fix); // the scan finished at the head: its end brings the screen there
  await expect(chipOf(page, NEW)).toBeVisible();
  await expect(code(page)).toContainText("customer_id = %s");
});
