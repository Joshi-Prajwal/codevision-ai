import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// Settings → Send feedback on mock data (nothing leaves the browser): every state of the form (required description, steps for
// bug reports only, screenshots with preview and remove, what diagnostics are attached, sending, sent, failed, the hourly
// limit), the ways in (Help menu, command palette, "Report this problem" on an error), keyboard alone, and axe in both themes.

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const shot = (name: string, mimeType = "image/png", buffer = PNG) => ({ name, mimeType, buffer });

// A token-shaped value built at run time, so the repository's key scan never sees one in the source.
const FAKE_TOKEN = "ghp_" + "abc123".repeat(6);

const form = (page: import("@playwright/test").Page) => page.getByRole("form", { name: "Feedback form" });

test("the form has the four types, the helper list, and steps for bug reports only", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback");
  await expect(page.getByRole("heading", { level: 2, name: "Send feedback" })).toBeVisible();
  const f = form(page);
  const types = f.getByRole("group", { name: "Feedback type" });
  for (const t of ["Bug report", "Feature request", "Account and sign-in", "General feedback"]) await expect(types.getByRole("radio", { name: new RegExp(t) })).toBeVisible();
  await expect(types.getByRole("radio", { name: /Bug report/ })).toBeChecked();
  // The legend sits inside the card's padding, not on its top edge.
  const [card, legend] = await Promise.all([f.boundingBox(), f.locator("legend").boundingBox()]);
  expect(legend!.y - card!.y).toBeGreaterThanOrEqual(12);
  const description = f.getByRole("textbox", { name: /Description/ });
  await expect(description).toHaveAccessibleDescription(/Steps to reproduce.*Expected behaviour.*Actual behaviour.*Any error messages.*Anything else/);
  await expect(f.getByRole("textbox", { name: /Steps to reproduce/ })).toBeVisible();
  await types.getByRole("radio", { name: /Feature request/ }).check();
  await expect(f.getByRole("textbox", { name: /Steps to reproduce/ })).toHaveCount(0);
  await expect(f.getByRole("textbox", { name: "Send as" })).toHaveValue("maya@example.com");
  await expect(f.getByRole("textbox", { name: "Send as" })).toHaveAttribute("readonly", "");
});

test("a description is required: sending without one says so and focuses it", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback");
  const f = form(page);
  await f.getByRole("button", { name: "Submit" }).click();
  const description = f.getByRole("textbox", { name: /Description/ });
  await expect(description).toBeFocused();
  await expect(description).toHaveAttribute("aria-invalid", "true");
  await expect(f.getByText("Describe the problem or idea before sending.")).toBeVisible();
  await description.fill("Now it has one.");
  await expect(f.getByText("Describe the problem or idea before sending.")).toHaveCount(0);
});

test("screenshots: a preview for each, remove, at most two, only PNG JPEG or WebP under 5 MB", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback");
  const f = form(page);
  const input = f.locator('input[type="file"]');
  await input.setInputFiles([shot("one.png")]);
  await expect(f.getByRole("img", { name: "Preview of one.png" })).toBeVisible();
  await input.setInputFiles([shot("notes.gif", "image/gif")]);
  await expect(f.getByText("notes.gif isn't a PNG, JPEG or WebP image.")).toBeVisible();
  await input.setInputFiles([shot("huge.png", "image/png", Buffer.alloc(5 * 1024 * 1024 + 1))]);
  await expect(f.getByText("huge.png is larger than 5 MB.")).toBeVisible();
  await input.setInputFiles([shot("two.webp", "image/webp")]);
  await expect(f.getByRole("list", { name: "Attached screenshots" }).getByRole("listitem")).toHaveCount(2);
  await expect(f.getByRole("button", { name: "Choose image" })).toBeDisabled();
  await f.getByRole("button", { name: "Remove one.png" }).click();
  await expect(f.getByRole("img", { name: "Preview of one.png" })).toHaveCount(0);
  await expect(f.getByRole("button", { name: "Choose image" })).toBeEnabled();
});

test("diagnostics: off until ticked, and what is attached can be seen first (masked, path only)", async ({ page }) => {
  await gotoSignedIn(page, `/settings?section=feedback&secret=${FAKE_TOKEN}`);
  const f = form(page);
  await expect(f.getByText("See what is attached")).toHaveCount(0);
  await f.getByRole("checkbox", { name: "Attach diagnostic information" }).check();
  await f.getByText("See what is attached").click();
  const preview = f.locator("pre");
  await expect(preview).toContainText('"page": "/settings"');
  await expect(preview).toContainText('"browser"');
  await expect(preview).not.toContainText("ghp_");
  await expect(preview).not.toContainText("secret=");
});

test("sending shows Sending, then an honest success without email", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback");
  const f = form(page);
  await f.getByRole("textbox", { name: /Description/ }).fill("The history chart is empty after a scan.");
  await f.getByRole("textbox", { name: /Steps to reproduce/ }).fill("1. Scan\n2. Open History");
  await f.locator('input[type="file"]').setInputFiles([shot("chart.png")]);
  await f.getByRole("button", { name: "Submit" }).click();
  await expect(f.getByRole("button", { name: "Sending…" })).toBeDisabled();
  const done = page.getByRole("status").filter({ hasText: "Thanks: your bug report was sent." });
  await expect(done).toBeVisible();
  await expect(done).toBeFocused();
  await expect(done).toContainText("This server doesn't send email, so there is no confirmation email.");
  await expect(done).toContainText(/Reference fb_[0-9a-f]{6}/);
  await done.getByRole("button", { name: "Send another" }).click();
  await expect(form(page).getByRole("textbox", { name: /Description/ })).toHaveValue("");
});

test("with email set up, success says a confirmation is on its way", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback&feedback=smtp");
  await form(page).getByRole("radio", { name: /General feedback/ }).check();
  await form(page).getByRole("textbox", { name: /Description/ }).fill("Nice work.");
  await form(page).getByRole("button", { name: "Submit" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Thanks: your general feedback was sent." })).toContainText("a confirmation email is on its way to maya@example.com");
});

test("a failure says it wasn't sent and keeps the text", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback&feedback=fail");
  const f = form(page);
  await f.getByRole("textbox", { name: /Description/ }).fill("Keep me.");
  await f.getByRole("button", { name: "Submit" }).click();
  await expect(f.getByRole("alert")).toHaveText("Not sent: The CodeVision API returned 503. Your text is kept; try again.");
  await expect(f.getByRole("textbox", { name: /Description/ })).toHaveValue("Keep me.");
});

test("the hourly limit says when another report can be sent, in local time", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback&feedback=limit");
  const f = form(page);
  await f.getByRole("textbox", { name: /Description/ }).fill("Again.");
  await f.getByRole("button", { name: "Submit" }).click();
  await expect(f.getByRole("alert")).toHaveText(/^Not sent: You've sent 5 reports in the last hour\. You can send another at \d{2}:\d{2}\./);
});

test("an admin is told when this server sends no email", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback&feedback=admin");
  await expect(form(page).getByText(/email isn't set up on this server .* stored and shown in the admin panel only/)).toBeVisible();
  await gotoSignedIn(page, "/settings?section=feedback");
  await expect(form(page).getByText(/Admin note/)).toHaveCount(0);
});

test("the Help menu and the command palette open Send feedback", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: "Send feedback" }).click();
  await expect(page).toHaveURL(/section=feedback/);
  await expect(page.getByRole("heading", { level: 2, name: "Send feedback" })).toBeVisible();

  await gotoSignedIn(page, "/home");
  await expect(page.getByRole("button", { name: "Help" })).toBeVisible(); // the app shows its page and starts listening for shortcuts together, after "load"
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill("send feedback");
  await palette.getByRole("option", { name: /Send feedback/ }).click();
  await expect(page).toHaveURL(/section=feedback/);
});

test("Report this problem on an error opens a bug report with what failed and diagnostics", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=usage&state=error");
  const alert = page.getByRole("alert").filter({ hasText: "Couldn't load your usage" });
  await alert.getByRole("link", { name: "Report this problem" }).click();
  await expect(page).toHaveURL(/section=feedback/);
  const f = form(page);
  await expect(f.getByRole("radio", { name: /Bug report/ })).toBeChecked();
  await expect(f.getByRole("textbox", { name: /Description/ })).toHaveValue(/^What failed: Couldn't load your usage — Nothing was changed/);
  await expect(f.getByRole("checkbox", { name: "Attach diagnostic information" })).toBeChecked();
});

test("the whole form works by keyboard alone", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback");
  const f = form(page);
  await f.getByRole("radio", { name: /Bug report/ }).focus();
  await page.keyboard.press("ArrowRight"); // radios move with the arrow keys
  await expect(f.getByRole("radio", { name: /Feature request/ })).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(f.getByRole("textbox", { name: /Description/ })).toBeFocused();
  await page.keyboard.type("Keyboard only.");
  await page.keyboard.press("Tab");
  await expect(f.getByRole("button", { name: "Choose image" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(f.getByRole("checkbox", { name: "Attach diagnostic information" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(f.getByRole("checkbox", { name: "Attach diagnostic information" })).toBeChecked();
  for (let i = 0; i < 6 && !(await f.getByRole("button", { name: "Submit" }).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(f.getByRole("button", { name: "Submit" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Thanks: your feature request was sent." })).toBeFocused();
});

for (const theme of ["dark", "light"] as const) {
  for (const more of [false, true]) {
    test(`send feedback passes axe and fits 390 px (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await gotoSignedIn(page, "/settings?section=feedback&feedback=admin");
      const f = form(page);
      await f.locator('input[type="file"]').setInputFiles([shot("one.png")]);
      await f.getByRole("checkbox", { name: "Attach diagnostic information" }).check();
      await f.getByText("See what is attached").click();
      await f.getByRole("button", { name: "Submit" }).click(); // the required-field error state
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await page.waitForTimeout(300);
        const { violations } = await new AxeBuilder({ page }).include("main").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
        expect(await horizontalOverflow(page)).toBe(0);
      }
    });
  }
}
