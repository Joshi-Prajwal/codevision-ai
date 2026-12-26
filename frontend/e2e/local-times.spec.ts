import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, openRepoInWorkspace } from "./fixtures";

// Times are shown in the viewer's own time zone (the API sends UTC). Two zones 25 hours apart (UTC+14 and UTC-11), so every
// instant falls on a different calendar day in each: the day boundary is always crossed.

const ZONES = [
  { zone: "Pacific/Kiritimati", offset: "UTC+14:00" },
  { zone: "Pacific/Pago_Pago", offset: "UTC-11:00" },
];

/** What the UI should show for an instant in that zone ("2026-10-08 14:32"). */
function expected(iso: string, timeZone: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

async function firstHistoryTime(page: Page) {
  await gotoSignedIn(page, "/history");
  const cell = page.locator("time[datetime]").first();
  await expect(cell).toBeVisible();
  return { iso: (await cell.getAttribute("datetime"))!, text: (await cell.innerText()).replace(/\s+/g, " ").trim(), title: (await cell.getAttribute("title"))! };
}

for (const { zone, offset } of ZONES) {
  test.describe(`in ${zone}`, () => {
    test.use({ timezoneId: zone });

    test("history shows the scan's start in this zone, with the offset in the tooltip", async ({ page }) => {
      const { iso, text, title } = await firstHistoryTime(page);
      expect(iso).toMatch(/(Z|[+-]00:00)$/); // the stored value is UTC
      const want = expected(iso, zone);
      expect(text).toBe(`${want.day} ${want.time}`);
      expect(title).toBe(`${want.day} ${want.time} (${offset})`);
      expect(text).not.toContain("UTC");
    });

    test("a message that says when AI is back shows that time here, not UTC", async ({ page }) => {
      await gotoSignedIn(page, "/workspace");
      await openRepoInWorkspace(page, /invoice-service/);
      await page.getByRole("tab", { name: "Chat" }).click();
      await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
      const box = page.getByLabel("Message the assistant");
      await expect(box).toBeEnabled();
      await box.fill("unavailable please");
      await box.press("Enter");
      const note = page.getByText(/AI unavailable until/).last();
      await expect(note).toBeVisible();
      const shown = (await note.innerText()).match(/until ((\d{1,2} \w{3} )?\d\d:\d\d) \(/)?.[1];
      expect(shown, "a local time, not an ISO instant").toBeTruthy();
      expect(await note.innerText()).not.toMatch(/T\d\d:\d\d|UTC/);
      // About 25 minutes from now on this zone's clock (the sample rounds to the minute): within two minutes of it.
      const local = await page.evaluate(() => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 25 * 60_000)));
      const minutes = (hm: string) => +hm.slice(-5, -3) * 60 + +hm.slice(-2);
      const apart = Math.abs(minutes(shown!) - minutes(local));
      expect(Math.min(apart, 1440 - apart)).toBeLessThanOrEqual(2);
    });
  });
}

test("the two zones put the same scan on different days (the day boundary)", async ({ browser }) => {
  const days: string[] = [];
  for (const { zone } of ZONES) {
    const context = await browser.newContext({ timezoneId: zone });
    const page = await context.newPage();
    const { iso, text } = await firstHistoryTime(page);
    expect(text.startsWith(expected(iso, zone).day)).toBe(true);
    days.push(text.slice(0, 10));
    await context.close();
  }
  expect(days[0]).not.toBe(days[1]);
});
