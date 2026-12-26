import { test, expect, approveFix, gotoSignedIn, openRepoInWorkspace, seedSession, MOD, allowScan } from "./fixtures";

// The whole product journey, page by page. Each test starts from a fresh page (the mock
// backend state lives in memory per page load).

test("login → OAuth callback → dashboard", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Sign in with GitHub" }).click(); // the slide control: a click completes it
  await page.waitForURL(/\/auth\/callback\?provider=github/);
  await page.waitForURL(/\/home$/);
  await expect(page.getByRole("heading", { level: 1, name: /Good (morning|afternoon|evening), Maya/ })).toBeVisible();
});

test("login with Google also lands on the dashboard", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("radiogroup", { name: "Sign in with" }).getByRole("radio", { name: "Google" }).click();
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.waitForURL(/\/home$/);
});

test("onboarding: a new user can finish and reach the dashboard", async ({ page }) => {
  await gotoSignedIn(page, "/onboarding", { onboarded: false });
  await expect(page.getByRole("heading", { level: 1, name: "Connect a repository source" })).toBeVisible();
  await page.getByRole("button", { name: "Enter workspace" }).click();
  await page.waitForURL(/\/home$/);
  // Onboarded now: /onboarding sends you home.
  await page.goto("/onboarding");
  await page.waitForURL(/\/home$/);
});

test("add repositories: My Repos and Paste Any Repo", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();

  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("checkbox", { name: "Select acme/notification-hub" }).click();
  await dialog.getByRole("radiogroup", { name: "Privacy mode" }).getByRole("radio", { name: /^Cloud/ }).check(); // private: no default
  await allowScan(dialog);
  await dialog.getByRole("button", { name: "Add to queue" }).click();
  await expect(page.getByText("Added acme/notification-hub to the queue")).toBeVisible();

  await page.getByRole("button", { name: "Add repository" }).click();
  await dialog.getByRole("tab", { name: "Paste Any Repo" }).click();
  await dialog.getByRole("textbox", { name: "Repository URL" }).fill("https://github.com/acme-labs/shopfront");
  await expect(dialog.getByText("Valid", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Scan", exact: true })).toBeDisabled(); // permission not confirmed yet
  await allowScan(dialog);
  await dialog.getByRole("button", { name: "Scan", exact: true }).click();
  await expect(page.getByText("Added acme-labs/shopfront to the queue")).toBeVisible();
  await expect(page.getByText("acme-labs/shopfront").first()).toBeVisible();
});

test("scan overview → workspace", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs");
  await expect(page.getByRole("heading", { level: 1, name: /docs-portal/ })).toBeVisible();
  await page.getByRole("button", { name: "Open in Workspace", exact: true }).click();
  await page.waitForURL(/\/workspace$/);
  await expect(page.getByRole("tab", { name: /Findings/ })).toBeVisible();
});

test("workspace: open file, select finding, hover card, fix review reject → review again → approve", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click();
  await expect(page.getByRole("tab", { name: "tokens.py", selected: true })).toBeVisible();
  await expect(page.getByText("Ln 16")).toBeVisible();

  // Explorer: open another file.
  await page.getByRole("button", { name: /^passwords\.py/ }).click();
  await expect(page.getByRole("tab", { name: "passwords.py", selected: true })).toBeVisible();
  await page.getByRole("tab", { name: "tokens.py" }).click();

  // Hover card over the squiggled line.
  // Decorations render once Monaco has mounted (slow on a cold dev server): retry the hover.
  const squiggle = page.locator(".cv-squiggle-critical").first();
  await expect(async () => {
    await page.mouse.move(0, 0);
    await squiggle.hover();
    await expect(page.getByRole("dialog", { name: /Finding: JWT signature not verified/ })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 45_000 });

  // Suggest fix → Fix review.
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click(); // collapse
  await page.getByRole("button", { name: /^JWT signature not verified/ }).click(); // expand
  await page.getByRole("button", { name: "Suggest fix" }).click();
  await page.waitForURL(/\/workspace\/fix\/f_bill_jwt$/);
  // Reject returns to the workspace; the finding offers "Review again", which fetches a new proposal.
  await page.getByRole("button", { name: "Reject" }).click();
  await page.waitForURL(/\/workspace$/);
  await expect(page.getByText("You rejected this fix.")).toBeVisible();
  await page.getByRole("button", { name: "Review again" }).click();
  await page.waitForURL(/\/workspace\/fix\/f_bill_jwt$/);
  await expect(page.getByRole("button", { name: "Approve" })).toBeEnabled();
  // Review again on the fix screen too.
  await page.getByRole("button", { name: "Review again" }).click();
  await expect(page.getByText("New proposal ready")).toBeVisible();
  // The toast lies over the Approve button and pauses while the pointer is on it: move away and let it go, as a person
  // would (its time is never shortened).
  await page.mouse.move(0, 0);
  await expect(page.getByRole("status").filter({ hasText: "New proposal ready" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Approve" })).toBeEnabled();
  await approveFix(page);
  await page.waitForURL(/\/workspace$/);
  await expect(page.getByText(/Fix applied to tokens\.py/)).toBeVisible();
});

test("validation panel runs every step and unlocks approve", async ({ page }) => {
  await gotoSignedIn(page, "/workspace/fix/f_bill_sqli");
  await page.getByRole("button", { name: "Validate", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Validation" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(/running/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve" })).toBeDisabled();
  await expect(drawer.getByText("6 passed")).toBeVisible({ timeout: 30_000 });
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("button", { name: "Approve" })).toBeEnabled();
});

test("bottom panel tabs all render", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  for (const [tab, text] of [
    ["Problems", /problems/],
    ["Review Log", /session sx_/],
    ["Security Log", /isolated sandbox/],
    ["Agents", /root-agent/],
    ["Terminal", null],
  ] as const) {
    await page.getByRole("tab", { name: new RegExp(`^${tab}`) }).click();
    const panel = page.getByRole("tabpanel", { name: new RegExp(`^${tab}`) });
    await expect(panel).toBeVisible();
    if (text) await expect(panel.getByText(text).first()).toBeVisible();
  }
  await expect(page.locator(".xterm")).toBeVisible();
});

test("security center → security report", async ({ page }) => {
  await gotoSignedIn(page, "/security");
  await expect(page.getByRole("heading", { level: 1, name: "Security Center" })).toBeVisible();
  await expect(page.getByRole("table", { name: "open vulnerabilities" })).toBeVisible();
  await page.getByRole("link", { name: "docs-portal" }).first().click();
  await page.waitForURL(/\/security\/repo_docs$/);
  await expect(page.getByRole("heading", { level: 1, name: "Security Report" })).toBeVisible();
  await page.getByRole("button", { name: "Draft private report" }).click();
  await expect(page.getByRole("dialog", { name: "Draft private report" })).toBeVisible();
});

test("final report and its print view", async ({ page }) => {
  await gotoSignedIn(page, "/reports/repo_docs");
  await expect(page.getByRole("heading", { level: 1, name: "northwind-labs/docs-portal" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "All findings" })).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("button", { name: "Export PDF" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "All findings" })).toBeVisible();
  await page.emulateMedia({ media: "screen" });
});

test("history: search, J/K and Enter", async ({ page }) => {
  await gotoSignedIn(page, "/history");
  await expect(page.getByRole("heading", { level: 1, name: "History" })).toBeVisible();
  await expect(page.getByText(/^Showing 1–6 of \d+/)).toBeVisible();
  await page.locator("h1").click();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  const focusedRow = await page.evaluate(() => document.activeElement?.closest("tr")?.querySelector("td")?.textContent);
  expect(focusedRow).toBeTruthy();
  await page.keyboard.press("k");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/(reports|repo)\//);
  await page.goBack();
  await page.getByRole("textbox", { name: "Search repo, branch or commit" }).fill("invoice");
  await expect(page.getByText(/^Showing 1–\d of \d+/)).toBeVisible();
});

test("settings: theme, font size, reduce motion persist", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=appearance");
  await page.getByRole("radio", { name: "Light" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Larger" }).click();
  await expect(page.locator("output").first()).toHaveText("14 px");
  await page.getByRole("switch", { name: "Reduce motion" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-reduce-motion", "true");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-reduce-motion", "true");
  await expect(page.locator("output").first()).toHaveText("14 px");
});

test("overlays: command palette, notifications, shortcuts modal", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("heading", { name: "Scan queue" })).toBeVisible();

  await page.keyboard.press(`${MOD}+k`);
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await page.keyboard.type("history");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/history$/);

  await page.getByRole("button", { name: /^Notifications/ }).click();
  const menu = page.getByRole("dialog", { name: "Notifications" });
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name: "Mark all read" }).click();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Notifications" })).toBeFocused();

  await page.keyboard.press(`${MOD}+/`);
  const modal = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(modal).toBeVisible();
  await modal.getByRole("radio", { name: "macOS" }).click();
  await expect(modal.getByText("⌘").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
});

test("sign out → protected routes send you to login; back button does not restore access", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL(/\/login$/);
  await page.goBack();
  await page.waitForURL(/\/login$/);
  for (const path of ["/home", "/workspace", "/security", "/history", "/settings", "/reports/repo_docs"]) {
    await page.goto(path);
    await page.waitForURL(/\/login$/);
  }
  await seedSession(page); // (re-seed so later tests in this worker are unaffected)
});
