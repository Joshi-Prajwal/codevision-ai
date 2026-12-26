import { test as base, expect, type Locator, type Page } from "@playwright/test";

// Shared fixtures: every test fails on console errors, uncaught page errors and React
// warnings (hydration mismatches, setState on unmounted components, key warnings…).

export const USER = {
  id: "usr_01",
  name: "Maya Kowalski",
  login: "mkowalski",
  email: "maya@example.com",
  provider: "github",
  githubConnected: true,
  onboarded: true,
  admin: false,
};

/** Console messages that are expected, not bugs. */
const ALLOWED = [
  // The 404 page is served with a real 404 status; Chrome logs the document response.
  /Failed to load resource: the server responded with a status of 404/,
  // Next dev server chatter.
  /Download the React DevTools/,
  /\[HMR\]|\[Fast Refresh\]/,
];

/**
 * Monaco rejects in-flight editor work with "Canceled" when an editor/model is disposed
 * mid-task (fast tab switching). Chrome reports it without dispatching an
 * unhandledrejection event, so page code can't intercept it. Exactly that message is
 * expected; anything else still fails.
 */
const ALLOWED_PAGE_ERRORS = [/^Canceled$/];

/**
 * Init script (runs before the page's own scripts): sets the Glass effect to `percent` in the saved settings. CV_GLASS=<0-100>
 * runs a whole spec at that level (the app's own default, 40, when unset); the contrast audit sets it per context.
 */
export function setGlassLevel(percent: string | undefined) {
  // Once per tab: a reload or a later navigation keeps whatever the test or the app has saved since.
  if (percent === undefined || percent === "" || sessionStorage.getItem("cv-glass-seeded")) return;
  sessionStorage.setItem("cv-glass-seeded", "1");
  let saved: { state?: Record<string, unknown> } = {};
  try {
    saved = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
  } catch {}
  localStorage.setItem("cv-settings", JSON.stringify({ version: 0, ...saved, state: { ...saved.state, "workbench.glassEffect": Number(percent) } }));
  localStorage.setItem("cv-glass-touched", "1");
}

type Fixtures = { consoleProblems: string[]; glassLevel: void };

/** "Leave site?" prompts are accepted and counted (see beforeUnloadCount). */
const beforeUnloads = new WeakMap<Page, number>();
export const beforeUnloadCount = (page: Page) => beforeUnloads.get(page) ?? 0;

export const test = base.extend<Fixtures>({
  glassLevel: [
    async ({ page }, use) => {
      await page.addInitScript(setGlassLevel, process.env.CV_GLASS);
      await use();
    },
    { auto: true },
  ],
  consoleProblems: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on("console", (msg) => {
        const text = msg.text();
        if (ALLOWED.some((re) => re.test(text))) return;
        if (msg.type() === "error" || (msg.type() === "warning" && /react|hydrat|Warning:/i.test(text))) {
          problems.push(`[${msg.type()}] ${text}`);
        }
      });
      page.on("pageerror", (err) => {
        if (ALLOWED_PAGE_ERRORS.some((re) => re.test(err.message))) return;
        problems.push(`[pageerror] ${err.message}${process.env.PW_STACKS ? `
${err.stack}` : ""}`);
      });
      page.on("dialog", (d) => {
        if (d.type() === "beforeunload") {
          beforeUnloads.set(page, (beforeUnloads.get(page) ?? 0) + 1);
          return void d.accept();
        }
        problems.push(`[dialog] unexpected ${d.type()}: ${d.message()}`); // e.g. alert() from injected script
        void d.dismiss();
      });
      await use(problems);
      expect(problems, "console errors / page errors / dialogs").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Signed-in session without going through the login UI (sessionStorage mock session). */
export async function seedSession(page: Page, overrides: Partial<typeof USER> = {}, options: { noticeUnread?: boolean; freshLayout?: boolean } = {}) {
  await page.goto("/login");
  await page.evaluate(({ u, noticeUnread, freshLayout }) => {
    sessionStorage.setItem("cv-session", JSON.stringify(u));
    // An existing user who opened the bottom panel, the outline and the queue (lib/layout.ts), unless a test wants the
    // layout a new user sees.
    if (freshLayout) localStorage.removeItem("cv-panels");
    else if (!localStorage.getItem("cv-panels")) localStorage.setItem("cv-panels", JSON.stringify({ bottom: true, outline: true, queue: true }));
    // The first-run tour has been seen, unless a test says otherwise (tour.spec.ts).
    let saved: { state?: Record<string, unknown> } = {};
    try {
      saved = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
    } catch {}
    // (tour.spec.ts asks for the tour with the old flat name; the app itself stores the registry key, default false)
    // The untrusted-code notice has been read for the sample repositories (it takes room from the editor), unless a test asks for it.
    const seen = noticeUnread ? [] : ["repo_billing", "repo_docs", "repo_cache", "repo_acme_labs_shopfront"];
    if (saved?.state?.tourDone === undefined)
      localStorage.setItem("cv-settings", JSON.stringify({ version: 0, ...saved, state: { ...saved?.state, "workbench.tourDone": true, "privacy.untrustedNoticeSeen": seen } }));
    // The bottom panel open (the account's saved layout, lib/workbenchLayout.ts), unless a test wants a new user's layout. The page that
    // is open here (/login) has usually saved every default already (a production build is quick), so the value is set outright, once per
    // tab: a test that seeds again after changing the layout keeps its own.
    const now = JSON.parse(localStorage.getItem("cv-settings") ?? "{}");
    const state = { ...now.state };
    if (freshLayout) delete state["workbench.layout.panelVisible"];
    else if (!sessionStorage.getItem("cv-e2e-layout-seeded")) state["workbench.layout.panelVisible"] = true;
    sessionStorage.setItem("cv-e2e-layout-seeded", "1");
    localStorage.setItem("cv-settings", JSON.stringify({ version: 0, ...now, state }));
  }, { u: { ...USER, ...overrides }, noticeUnread: options.noticeUnread === true, freshLayout: options.freshLayout === true });
}

export async function gotoSignedIn(page: Page, path: string, overrides: Partial<typeof USER> = {}, options: { noticeUnread?: boolean; freshLayout?: boolean } = {}) {
  await seedSession(page, overrides, options);
  await page.goto(path);
}

/** Approve → confirm the pull request dialog → (mock mode) the sample result → Done. */
export async function approveFix(page: Page) {
  await page.getByRole("button", { name: "Approve" }).click();
  const dialog = page.getByRole("dialog", { name: "Open a pull request?" });
  await expect(dialog.getByText("is not touched")).toBeVisible();
  await dialog.getByRole("button", { name: "Create branch and pull request" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
}

/** Horizontal overflow of the page and of the main scroll container (0 = none). */
export async function horizontalOverflow(page: Page) {
  return page.evaluate(() => {
    const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const main = document.querySelector("main");
    const inner = main ? main.scrollWidth - main.clientWidth : 0;
    return Math.max(doc, inner);
  });
}

/** Pick a repository from the workspace explorer's queue list. */
export async function openRepoInWorkspace(page: Page, name: RegExp) {
  await page.getByRole("button", { name }).first().click();
}

export const MOD = process.platform === "darwin" ? "Meta" : "Control";

/** Click into the active Monaco editor and wait until it really has keyboard focus. */
export async function focusEditor(page: Page) {
  const lines = page.locator(".monaco-editor .view-lines").first();
  await expect(lines).toBeVisible();
  await expect(async () => {
    await lines.click();
    expect(await page.evaluate(() => !!document.activeElement?.closest(".monaco-editor"))).toBe(true);
  }).toPass();
}

/** Ticks the Add repository dialog's required "I own this code or have permission to scan it". */
export async function allowScan(dialog: Locator) {
  await dialog.getByRole("checkbox", { name: "I own this code or have permission to scan it" }).check();
}
