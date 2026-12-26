import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// The admin panel on mock data (nothing leaves the browser): only an admin sees the link and the panel; feedback can be
// filtered, searched, opened, given a status and notes, and a reply previewed (sending is off without email); users show
// their sign-in methods and usage and take a limit override with a reason; every change lands in the read-only audit log.

const ADMIN = { admin: true };

test("someone who isn't an admin sees no link and no panel", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Admin" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await gotoSignedIn(page, "/admin");
  await expect(page.getByText("This page is for admins")).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Admin sections" })).toHaveCount(0);
});

test("an admin opens the panel from the account menu", async ({ page }) => {
  await gotoSignedIn(page, "/home", ADMIN);
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Admin" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { level: 1, name: "Admin" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Feedback" })).toHaveAttribute("aria-selected", "true");
});

test("feedback: filter, search, open, set a status and add a note", async ({ page }) => {
  await gotoSignedIn(page, "/admin", ADMIN);
  const list = page.getByRole("region", { name: "Feedback list" });
  await expect(list.getByRole("listitem")).toHaveCount(3);
  await expect(list.getByRole("navigation", { name: "Reports pages" })).toContainText("3 reports · page 1 of 1");
  await expect(list.getByRole("button", { name: "Previous" })).toBeDisabled();

  await page.getByRole("combobox", { name: "Status" }).selectOption("planned");
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("export the security report as Markdown");
  await page.getByRole("combobox", { name: "Status" }).selectOption("");
  await page.getByRole("searchbox", { name: "Search feedback" }).fill("google");
  await page.getByRole("search", { name: "Filter feedback" }).getByRole("button", { name: "Search" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search feedback" }).fill("nothing like this");
  await page.getByRole("search", { name: "Filter feedback" }).getByRole("button", { name: "Search" }).click();
  await expect(list).toContainText("No feedback matches these filters.");
  await page.getByRole("searchbox", { name: "Search feedback" }).fill("");
  await page.getByRole("search", { name: "Filter feedback" }).getByRole("button", { name: "Search" }).click();

  await list.getByRole("button", { name: /history chart stays empty/ }).click();
  const report = page.getByRole("region", { name: "Report fb_a1c2e3" });
  await expect(report.getByRole("heading", { level: 2 })).toBeFocused();
  await expect(report).toContainText("1. Scan docs-portal");
  await expect(report).toContainText('"page": "/history"');
  await report.getByRole("combobox", { name: "Status" }).selectOption("done");
  await expect(report.getByRole("status")).toHaveText("Status set to Done.");
  await expect(list.getByRole("listitem").filter({ hasText: "history chart" })).toContainText("Done");

  await report.getByRole("textbox", { name: "Add an internal note" }).fill("Seen on Windows too.");
  await report.getByRole("button", { name: "Add note" }).click();
  await expect(report.getByRole("listitem").filter({ hasText: "Seen on Windows too." })).toContainText("Internal note · Maya Kowalski");
});

test("a reply is previewed first, and sending is off when the server sends no email", async ({ page }) => {
  await gotoSignedIn(page, "/admin?feedback=fb_b4d5f6", ADMIN);
  const report = page.getByRole("region", { name: "Report fb_b4d5f6" });
  await expect(report.getByText(/Email isn't set up on this server .* replies can't be sent/)).toBeVisible();
  await report.getByRole("textbox", { name: /Reply to maya@example.com/ }).fill("Planned for the next release.");
  await report.getByRole("button", { name: "Preview reply" }).click();
  const preview = report.getByRole("region", { name: "Reply preview" });
  await expect(preview).toContainText("maya@example.com");
  await expect(preview).toContainText("Re: your feature request");
  await expect(preview).toContainText("Planned for the next release.");
  await expect(preview).toContainText("You wrote:");
  await expect(preview.getByRole("button", { name: "Send reply" })).toBeDisabled();
});

test("a report sent from the feedback form shows up in the panel", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=feedback", ADMIN);
  await page.getByRole("textbox", { name: /Description/ }).fill("Sent from the form, seen by the admin.");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Thanks: your bug report was sent.")).toBeVisible();
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Admin" }).click();
  await expect(page.getByRole("region", { name: "Feedback list" }).getByRole("listitem").first()).toContainText("Sent from the form, seen by the admin.");
});

test("users: sign-in methods, usage, and a limit override that needs a reason and is audited", async ({ page }) => {
  await gotoSignedIn(page, "/admin?tab=users", ADMIN);
  const sam = page.getByRole("region", { name: "Sam Rivera" });
  await expect(sam).toContainText("Google");
  await expect(sam).toContainText("Code review and security, 5-hour: 152,000 / 400,000 (62% left)");
  await sam.getByText("Change limits (server defaults now)").click();
  await sam.getByRole("spinbutton", { name: /Assistant, 5-hour/ }).fill("50000");
  await sam.getByRole("button", { name: "Save limits" }).click();
  await expect(sam.getByRole("status")).toHaveText("Give a reason for the change.");
  await sam.getByRole("textbox", { name: /Reason/ }).fill("Testing a lower limit");
  await sam.getByRole("button", { name: "Save limits" }).click();
  await expect(sam.getByRole("status")).toHaveText("Limits saved; they apply to the next model call.");
  await expect(sam.getByText("Limits set by an admin: Testing a lower limit")).toBeVisible();

  await page.getByRole("tab", { name: "Audit log" }).click();
  const log = page.getByRole("region", { name: "Audit log" });
  await expect(log.getByRole("listitem").first()).toContainText("admin.limits.set");
  await expect(log.getByRole("listitem").first()).toContainText('"assistant_5h":50000');
  await page.getByRole("textbox", { name: "Action starts with" }).fill("repo.");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(log.getByRole("listitem")).toHaveCount(1);
  await expect(log).toContainText("repo.delete");
  await expect(log.getByRole("button", { name: /delete|edit|remove/i })).toHaveCount(0); // read-only
});

test("the admin sections are tabs reachable by keyboard", async ({ page }) => {
  await gotoSignedIn(page, "/admin", ADMIN);
  await page.getByRole("tab", { name: "Feedback" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Users" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Users" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByRole("tab", { name: "Audit log" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/tab=audit/);
});

for (const theme of ["dark", "light"] as const) {
  for (const more of [false, true]) {
    test(`the admin panel passes axe and fits 390 px (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      for (const [path, ready] of [
        ["/admin?feedback=fb_a1c2e3", "Report fb_a1c2e3"],
        ["/admin?tab=users", "Sam Rivera"],
        ["/admin?tab=audit", "Audit log"],
      ] as const) {
        await gotoSignedIn(page, path, ADMIN);
        await expect(page.getByRole("region", { name: ready })).toBeVisible();
        if (path.includes("users")) await page.getByRole("region", { name: "Sam Rivera" }).getByText(/Change limits/).click();
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
          await page.waitForTimeout(300);
          const { violations } = await new AxeBuilder({ page }).include("main").analyze();
          const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
          expect(bad, `${path}: ${bad.join("\n")}`).toEqual([]);
          expect(await horizontalOverflow(page)).toBe(0);
        }
      }
    });
  }
}
