import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// The branch picker of the Add repository dialog (it replaced a native select whose list opened white in the dark theme
// and cut long names off): searchable, the default branch first, CodeVision's fix branches under their own heading, full
// names, keyboard, both themes and Increase contrast, 1440 and 390 px. Plus every other native select: its list is drawn in
// the theme's own colours.

const REPO = "acme/payments-api";
const FIX = ["codevision/fix-parameterise-the-orders-query-2b8d4f13", "codevision/fix-mask-the-api-key-in-the-request-log-7c1e9a40"];

async function openDialog(page: Page) {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog.getByRole("button", { name: `Branch for ${REPO}: main` })).toBeVisible();
  return dialog;
}

const trigger = (page: Page, branch = "main") => page.getByRole("dialog", { name: "Add repository" }).getByRole("button", { name: `Branch for ${REPO}: ${branch}` });
const search = (page: Page) => page.getByRole("combobox", { name: `Search branches for ${REPO}` });
const list = (page: Page) => page.getByRole("listbox", { name: `Branch for ${REPO}` });

test("the branch list: the default first, fix branches grouped, full names, search, keyboard, and focus back on the button", async ({ page }) => {
  await openDialog(page);
  await trigger(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(search(page)).toBeFocused();
  const groups = list(page).getByRole("group");
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(0)).toHaveAccessibleName("Default branch");
  await expect(groups.nth(0).getByRole("option")).toHaveText(["main default"]);
  await expect(groups.nth(1)).toHaveAccessibleName("Branches");
  await expect(groups.nth(2)).toHaveAccessibleName("CodeVision fix branches");
  await expect(groups.nth(2).getByRole("option")).toHaveText(FIX);
  // Every name is there in full: nothing is cut off or scrolls inside its row.
  for (const o of await list(page).getByRole("option").all()) expect(await o.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(groups.nth(0).getByRole("option")).toHaveAttribute("aria-selected", "true");

  // Type to filter; arrows and Enter choose; the button then names the branch in full and has focus again.
  await page.keyboard.type("orders");
  await expect(list(page).getByRole("option")).toHaveText([FIX[0]]);
  await page.keyboard.press("Enter");
  await expect(list(page)).toBeHidden();
  await expect(trigger(page, FIX[0])).toBeFocused();
  await expect(trigger(page, FIX[0])).toHaveAttribute("title", FIX[0]);

  // Typing on the button opens the list with the search started; Esc closes the list only, never the dialog.
  await page.keyboard.type("rel");
  await expect(search(page)).toHaveValue("rel");
  await expect(list(page).getByRole("option")).toHaveText(["release/3.1"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(list(page)).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Add repository" })).toBeVisible();
  await expect(trigger(page, FIX[0])).toBeFocused();

  // With the mouse: a click opens, an option chooses, a search with no match says so.
  await trigger(page, FIX[0]).click();
  await search(page).fill("nothing-like-this");
  await expect(list(page)).toContainText("No branch matches “nothing-like-this”.");
  await search(page).fill("");
  await list(page).getByRole("option", { name: "release/3.1" }).click();
  await expect(trigger(page, "release/3.1")).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  for (const contrast of ["no-preference", "more"] as const) {
    test(`the branch list is readable and passes axe (${theme}${contrast === "more" ? ", Increase contrast" : ""}, 1440 and 390 px)`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", contrast });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await openDialog(page);
        await trigger(page).click();
        await expect(list(page)).toBeVisible();
        const pop = page.locator("[popover]:popover-open");
        const { violations } = await new AxeBuilder({ page }).include("[popover]:popover-open").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
        // Its own colours, never the browser's white list: the surface is the theme's and the text reads on it.
        const colours = await pop.evaluate((el) => {
          const probe = document.createElement("div");
          probe.style.cssText = "background: var(--elevated); color: var(--text)";
          el.append(probe);
          const p = getComputedStyle(probe);
          const out = { text: getComputedStyle(el.querySelector("[role=option]")!).color, want: p.color };
          probe.remove();
          return out;
        });
        expect(colours.text).toBe(colours.want);
        const box = (await pop.boundingBox())!;
        expect(box.x >= 0 && box.x + box.width <= width, "the list stays on screen").toBe(true);
        expect(await horizontalOverflow(page)).toBe(0);
        await page.keyboard.press("Escape");
      }
    });
  }
}

test("the trigger keeps both ends of a long name, with the full name as its title and in its label", async ({ page }) => {
  await openDialog(page);
  await trigger(page).click();
  await list(page).getByRole("option", { name: FIX[1] }).click();
  const button = trigger(page, FIX[1]);
  await expect(button).toHaveAttribute("title", FIX[1]);
  await expect(button).toContainText(FIX[1].slice(-8)); // the end (the fix's id) is always visible
});

for (const theme of ["dark", "light"] as const) {
  test(`every native select lists its options in the theme's own colours (${theme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    let checked = 0;
    for (const path of ["/workspace", "/settings?section=all"]) {
      await gotoSignedIn(page, path);
      await page.waitForLoadState("load");
      await expect.poll(() => page.locator("select").count(), { timeout: 20_000 }).toBeGreaterThan(0);
      const wrong = await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.cssText = "background: var(--elevated); color: var(--text)";
        document.body.append(probe);
        const want = getComputedStyle(probe);
        const bad = [...document.querySelectorAll("select option")]
          .filter((o) => getComputedStyle(o).backgroundColor !== want.backgroundColor || getComputedStyle(o).color !== want.color)
          .map((o) => (o.closest("select")?.getAttribute("aria-label") ?? o.closest("select")?.id ?? "?") + ": " + o.textContent);
        probe.remove();
        return { bad, count: document.querySelectorAll("select").length };
      });
      expect(wrong.bad, path).toEqual([]);
      checked += wrong.count;
    }
    expect(checked).toBeGreaterThan(3);
  });
}
