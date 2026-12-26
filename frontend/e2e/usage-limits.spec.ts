import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// Settings → Usage and limits on mock data: the plan (Free beta, nothing to buy), both lanes with a ring per window, the
// percentage left, tokens used of the limit and the reset time in the viewer's own time zone; the states at 100, 20, 10 and
// 0 % say themselves in words, not colour alone; the top bar's notice appears at 10 % or less and links here.

const PROVIDER_NAMES = /nvidia|openrouter|gemini|groq|openai|ollama|kimi|qwen|llama|mistral|claude|anthropic|nemotron|api key/i;
const NOW = new Date("2026-10-29T10:00:00Z"); // sample resets: 5-hour at 13:12Z, weekly at 2 Nov 11:30Z

test("the plan and both lanes show what is left, tokens used and when each window resets", async ({ page }) => {
  await page.clock.setFixedTime(NOW);
  await gotoSignedIn(page, "/settings?section=usage");
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByRole("heading", { level: 2, name: "Usage and limits" })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Plan: Free beta" })).toBeVisible();
  await expect(panel.getByText("There is no billing, and nothing to upgrade.", { exact: false })).toBeVisible();
  await expect(panel.getByRole("button", { name: /upgrade|buy|billing/i })).toHaveCount(0);

  const scan = panel.getByRole("region", { name: "Code review and security" });
  const five = scan.getByRole("group", { name: "5-hour limit remaining" });
  await expect(five.getByText("62%")).toBeVisible();
  await expect(five).toHaveAccessibleDescription(/152,000 \/ 400,000 tokens used · resets at \d{2}:\d{2}/);
  await expect(scan.getByRole("group", { name: "Weekly limit remaining" }).getByText("81%")).toBeVisible();
  const assistant = panel.getByRole("region", { name: "Assistant" });
  await expect(assistant.getByRole("group", { name: "5-hour limit remaining" })).toHaveAccessibleDescription("0 / 150,000 tokens used · nothing used yet");
  await expect(panel.getByText(/Running low|Almost used up|Used up/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: /limit used up|% left/ })).toHaveCount(0); // nothing low: no notice
  expect(await panel.innerText()).not.toMatch(PROVIDER_NAMES);
  // The existing history charts are still there.
  await expect(panel.getByRole("img", { name: /Cloud tokens per day/ })).toBeVisible();
});

const STATES = [
  { left: 100, badge: null, notice: false },
  { left: 20, badge: "Running low", notice: false },
  { left: 10, badge: "Almost used up", notice: true },
  { left: 0, badge: "Used up", notice: true },
] as const;

for (const s of STATES) {
  test(`at ${s.left} % left the state is said in words and the notice ${s.notice ? "shows" : "stays away"}`, async ({ page }) => {
    await page.clock.setFixedTime(NOW);
    await gotoSignedIn(page, `/settings?section=usage&limits=${s.left}`);
    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText(`${s.left}%`).first()).toBeVisible();
    if (s.badge) await expect(panel.getByText(s.badge, { exact: true })).toHaveCount(4);
    else await expect(panel.getByText(/Running low|Almost used up|Used up/)).toHaveCount(0);
    const notice = page.getByRole("banner").getByRole("link", { name: /limit used up|% left/ });
    await expect(notice).toHaveCount(s.notice ? 1 : 0);
    if (s.left === 0) {
      await expect(panel.getByRole("status").filter({ hasText: "You've used your 5-hour Code review and security limit. It resets at" })).toBeVisible();
      await expect(panel.getByText("the deterministic rules still run", { exact: false })).toBeVisible();
      await expect(panel.getByText("Until then the assistant can't answer.")).toBeVisible();
      await expect(notice).toHaveAccessibleName(/^Code review and security limit used up\. You've used your/);
    }
  });
}

test("the notice links to Usage and limits", async ({ page }) => {
  await gotoSignedIn(page, "/home?limits=10");
  const notice = page.getByRole("banner").getByRole("link", { name: /Code review and security: 10% left/ });
  await expect(notice).toBeVisible();
  await notice.click();
  await expect(page).toHaveURL(/\/settings\?section=usage/);
  await expect(page.getByRole("heading", { level: 2, name: "Usage and limits" })).toBeVisible();
});

test("an empty account has every limit whole and no reset time", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=usage&state=empty");
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByText("100%")).toHaveCount(4);
  await expect(panel.getByText("nothing used yet", { exact: false })).toHaveCount(4);
  await expect(panel.getByText(/resets at/)).toHaveCount(0);
});

for (const [zone, five, week] of [
  ["Asia/Kolkata", "18:42", "2 Nov 17:00"],
  ["America/New_York", "09:12", "2 Nov 06:30"], // daylight saving ends on 1 Nov: UTC-5 by then
] as const) {
  test.describe(`reset times in ${zone}`, () => {
    test.use({ timezoneId: zone });
    test(`are shown in the viewer's own time (${zone})`, async ({ page }) => {
      await page.clock.setFixedTime(NOW);
      await gotoSignedIn(page, "/settings?section=usage");
      const scan = page.getByRole("region", { name: "Code review and security" });
      await expect(scan.getByRole("group", { name: "5-hour limit remaining" })).toHaveAccessibleDescription(new RegExp(`resets at ${five}$`));
      await expect(scan.getByRole("group", { name: "Weekly limit remaining" })).toHaveAccessibleDescription(new RegExp(`resets at ${week}$`));
    });
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const more of [false, true]) {
    test(`usage and limits pass axe and fit 390 px (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await gotoSignedIn(page, "/settings?section=usage&limits=10");
      await expect(page.getByText("Almost used up").first()).toBeVisible();
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
        await page.waitForTimeout(300);
        const { violations } = await new AxeBuilder({ page }).include("main").include("header").analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, bad.join("\n")).toEqual([]);
        expect(await horizontalOverflow(page)).toBe(0);
      }
    });
  }
}

test("the usage tab and the notice are reachable by keyboard", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=notifications&limits=0");
  await page.getByRole("tab", { name: "Notifications" }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("tab", { name: "Usage and limits" })).toHaveAttribute("aria-selected", "true");
  const notice = page.getByRole("banner").getByRole("link", { name: /limit used up/ });
  await notice.focus();
  await expect(notice).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/section=usage/);
});
