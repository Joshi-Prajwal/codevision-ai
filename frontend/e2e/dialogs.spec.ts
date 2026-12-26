import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// Every dialog: its text sits inside one padded content area (never at the dialog's edge), the dim behind it is a plain
// token colour (its ::backdrop never blurs), the dialog itself is glass only when the Glass effect is above 0 % (a blur of
// what is behind it; none at 0 %), and axe finds no serious or critical violation in it, at 390 px, 768 px and desktop, in
// both themes. The assistant's auto-mode confirmation is one click: Enter confirms, Esc cancels, focus stays inside and returns
// to the trigger.

type Opener = { name: string; open: (page: Page, width: number) => Promise<Locator> };

/** The assistant panel, open on the Assistant view (on a phone it is a drawer that closes when the window narrows: opened at that width). */
async function openAssistantAt(page: Page, width: number) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  if (width < 768) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("button", { name: "AI Assistant" }).first().click();
  }
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await expect(page.getByLabel("Message the assistant")).toHaveAttribute("placeholder", "Ask anything, @ to mention, / for actions"); // the session started
}

/** The mode picker (privacy mode, effort, approval): where the approval mode is chosen. */
const modePicker = (page: Page) => page.getByRole("button", { name: /^Mode: / });

const OPENERS: Opener[] = [
  {
    name: "Turn on Full auto",
    open: async (page, width) => {
      await openAssistantAt(page, width);
      await modePicker(page).click();
      await page.getByRole("menuitemradio", { name: "Full auto" }).click();
      const dialog = page.getByRole("dialog", { name: "Turn on Full auto?" });
      await dialog.getByText("What it never does").click(); // the collapsed part counts too
      return dialog;
    },
  },
  {
    name: "Review the change set",
    open: async (page, width) => {
      await openAssistantAt(page, width);
      const box = page.getByLabel("Message the assistant");
      await expect(box).toBeEnabled();
      await box.fill("Fix everything high and above");
      await box.press("Enter");
      await page.getByRole("region", { name: "Plan a change set?" }).getByRole("button", { name: "Approve" }).click();
      await page.getByRole("region", { name: "Change set", exact: true }).getByRole("button", { name: "Review changes" }).click();
      return page.getByRole("dialog", { name: "Review the change set" });
    },
  },
  {
    name: "Undo this fix",
    open: async (page) => {
      await gotoSignedIn(page, "/repo/repo_docs");
      await page.locator("li").filter({ hasText: "Unhandled rejection in async route" }).getByRole("button", { name: /^Undo fix/ }).click();
      return page.getByRole("dialog");
    },
  },
  {
    name: "Draft private report",
    open: async (page) => {
      await gotoSignedIn(page, "/security/repo_docs");
      await page.getByRole("button", { name: "Draft private report" }).click();
      return page.getByRole("dialog", { name: "Draft private report" });
    },
  },
  {
    name: "Test live apps",
    open: async (page) => {
      await gotoSignedIn(page, "/settings?section=analysis");
      await page.locator("#live-targets").click();
      return page.getByRole("dialog", { name: "Test live apps you own?" });
    },
  },
  {
    name: "Delete my account",
    open: async (page) => {
      await gotoSignedIn(page, "/settings?section=security");
      await page.getByRole("button", { name: "Delete my account", exact: true }).click();
      return page.getByRole("dialog");
    },
  },
];

/** Text nodes inside the dialog body that start closer than 16 px to the dialog's left or right edge. */
async function atTheEdge(dialog: Locator): Promise<string[]> {
  return dialog.evaluate((d) => {
    const box = d.getBoundingClientRect();
    const out: string[] = [];
    const walker = document.createTreeWalker(d, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? "").trim();
      if (!text || n.parentElement?.closest("header, footer")) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width && (r.left - box.left < 16 || box.right - r.right < 16)) out.push(text.slice(0, 40));
      }
    }
    return [...new Set(out)];
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const width of [390, 768, 1440]) {
    for (const o of OPENERS) {
      test(`${o.name}: padded, plainly dimmed and accessible at ${width}px (${theme})`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
        // Opened at desktop size (where every trigger is on screen), then the window narrows: the dialog reflows in place.
        const dialog = await o.open(page, width);
        await expect(dialog).toBeVisible();
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await page.waitForTimeout(300);
        expect(await atTheEdge(dialog), "text at the dialog's edge").toEqual([]);
        const filters = await dialog.evaluate((d) => ({
          self: getComputedStyle(d).backdropFilter,
          behind: getComputedStyle(d, "::backdrop").backdropFilter,
          solid: document.documentElement.dataset.glass === "off",
        }));
        expect(filters.behind === "none" || filters.behind === "", "the dim behind a dialog never blurs").toBe(true);
        if (filters.solid) expect(filters.self === "none" || filters.self === "", "at 0 % a dialog is solid").toBe(true);
        else expect(filters.self, "above 0 % a dialog is glass").toMatch(/blur\(/);
        const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
      });
    }
  }
}

test("the auto-mode confirmation: Enter confirms, Esc cancels and focus returns to the trigger, Tab stays inside", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await expect(page.getByLabel("Message the assistant")).toHaveAttribute("placeholder", "Ask anything, @ to mention, / for actions"); // the session started
  const radio = modePicker(page);
  const choose = async () => {
    await radio.click();
    await page.getByRole("menuitemradio", { name: "Assisted auto" }).click();
  };
  await choose();
  const dialog = page.getByRole("dialog", { name: "Turn on Assisted auto?" });
  await expect(dialog.getByRole("checkbox")).toHaveCount(0); // one click: nothing to tick first
  await expect(dialog.getByRole("button", { name: "Allow for this session" })).toBeFocused();
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(radio).toBeFocused();
  await expect(radio).toHaveAccessibleName(/, Manual$/);

  await choose();
  await expect(dialog.getByRole("button", { name: "Allow for this session" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(radio).toHaveAccessibleName(/, Assisted auto$/);
});

for (const theme of ["dark", "light"] as const) {
  test(`the change-set card in the conversation passes axe (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
    await openAssistantAt(page, 1440);
    const box = page.getByLabel("Message the assistant");
    await box.fill("Fix everything high and above");
    await box.press("Enter");
    await page.getByRole("region", { name: "Plan a change set?" }).getByRole("button", { name: "Approve" }).click();
    const card = page.getByRole("region", { name: "Change set", exact: true });
    await expect(card.getByRole("button", { name: "Review changes" })).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(300);
    const { violations } = await new AxeBuilder({ page }).include('[aria-label="Change set"]').analyze();
    const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
    expect(bad, bad.join("\n")).toEqual([]);
  });
}
