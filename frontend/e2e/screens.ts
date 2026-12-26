import type { Page } from "@playwright/test";
import { expect, gotoSignedIn } from "./fixtures";

// The main screens, shared by the page checks (pages.spec.ts) and the colour-contrast audit (contrast-audit.spec.ts).

export type PageDef = { name: string; path: string; signedOut?: boolean; onboarded?: boolean; admin?: boolean; ready: (p: Page) => Promise<void> };

const h1 = (name: string | RegExp) => async (p: Page) => {
  await expect(p.getByRole("heading", { level: 1, name })).toBeVisible();
};

export const PAGES: PageDef[] = [
  { name: "login", path: "/login", signedOut: true, ready: h1(/code review & security/) },
  { name: "onboarding", path: "/onboarding", onboarded: false, ready: h1("Connect a repository source") },
  { name: "home", path: "/home", ready: h1(/Good (morning|afternoon|evening)/) },
  { name: "scan overview", path: "/repo/repo_docs", ready: h1(/docs-portal/) },
  { name: "scan overview, waiting for the local model", path: "/repo/repo_docs?mock=local-waiting", ready: async (p) => void (await expect(p.getByRole("button", { name: "Run in Cloud" })).toBeVisible()) },
  { name: "scan overview, Hybrid", path: "/repo/repo_docs?mock=local-hybrid", ready: async (p) => void (await expect(p.getByText(/Analysed locally/)).toBeVisible()) },
  {
    name: "workspace",
    path: "/workspace",
    ready: async (p) => {
      // On a phone the AI panel is a drawer, opened on demand (AppShell): only check it where it sits beside the editor.
      if ((p.viewportSize()?.width ?? 1440) >= 768) await expect(p.getByRole("tab", { name: /Findings/ })).toBeVisible();
      await expect(p.getByRole("tab", { name: /^Terminal/ })).toBeVisible();
    },
  },
  {
    name: "workspace, More Actions menu",
    path: "/workspace",
    ready: async (p) => {
      await p.getByRole("button", { name: "More Actions..." }).first().click();
      await expect(p.getByRole("menu", { name: "More Actions..." })).toBeVisible();
    },
  },
  { name: "workspace, repository never scanned", path: "/workspace?mock=unscanned", ready: async (p) => void (await expect(p.getByRole("main").getByText("Not scanned yet", { exact: true })).toBeVisible()) },
  { name: "fix review", path: "/workspace/fix/f_bill_sqli", ready: async (p) => void (await expect(p.getByRole("button", { name: "Approve" })).toBeVisible()) },
  {
    name: "security center",
    path: "/security",
    ready: async (p) => {
      await h1("Security Center")(p);
      await expect(p.getByRole("radiogroup", { name: "Status" })).toBeVisible(); // the results, not the loading skeleton
    },
  },
  { name: "security report", path: "/security/repo_docs", ready: h1("Security Report") },
  { name: "final report", path: "/reports/repo_docs", ready: h1("northwind-labs/docs-portal") },
  { name: "history", path: "/history", ready: h1("History") },
  { name: "history trend and compare", path: "/history?repo=repo_docs", ready: h1("History") },
  { name: "stored report", path: "/reports/repo_docs?view=stored", ready: h1("northwind-labs/docs-portal") },
  { name: "settings", path: "/settings", ready: h1("Settings") },
  { name: "usage", path: "/settings?section=usage", ready: async (p) => void (await expect(p.getByRole("heading", { level: 2, name: "Usage and limits" })).toBeVisible()) },
  {
    name: "usage limits almost used up",
    path: "/settings?section=usage&limits=10",
    ready: async (p) => void (await expect(p.getByText("Almost used up").first()).toBeVisible()),
  },
  { name: "keyboard shortcuts", path: "/settings?section=keyboard", ready: async (p) => void (await expect(p.getByRole("heading", { level: 2, name: "Keyboard shortcuts" })).toBeVisible()) },
  {
    name: "layout menu",
    path: "/workspace",
    ready: async (p) => {
      await expect(p.getByRole("tab", { name: /^Terminal/ })).toBeVisible();
      await p.keyboard.press("Control+Alt+l"); // opens the full menu, or the folded one at phone width
      await expect(p.getByRole("menu").first()).toBeVisible();
    },
  },
  { name: "send feedback", path: "/settings?section=feedback&feedback=admin", ready: async (p) => void (await expect(p.getByRole("heading", { level: 2, name: "Send feedback" })).toBeVisible()) },
  { name: "admin", path: "/admin?feedback=fb_a1c2e3", admin: true, ready: async (p) => void (await expect(p.getByRole("region", { name: "Report fb_a1c2e3" })).toBeVisible()) },
  { name: "404", path: "/this/does/not-exist", ready: h1("This page took a wrong branch.") },
  { name: "legal", path: "/legal/privacy", ready: h1(/Privacy/) },
  {
    name: "add repository dialog",
    path: "/home",
    ready: async (p) => {
      await p.getByRole("button", { name: "Add repository" }).first().click();
      await expect(p.getByRole("dialog", { name: "Add repository" })).toBeVisible();
    },
  },
  {
    name: "command palette",
    path: "/workspace",
    ready: async (p) => {
      await expect(p.getByRole("tab", { name: /^Terminal/ })).toBeVisible();
      await p.keyboard.press("Control+k"); // the search button is an icon at phone width; the shortcut works everywhere
      await expect(p.getByRole("dialog", { name: "Command palette" })).toBeVisible();
    },
  },
  {
    name: "assistant",
    path: "/repo/repo_billing",
    ready: async (p) => {
      await p.getByRole("button", { name: "Open in Workspace", exact: true }).first().click();
      const chat = p.getByRole("tab", { name: "Chat" });
      await expect(p.getByRole("tab", { name: /^Terminal/ })).toBeVisible();
      // Narrower screens show the AI panel as a slide-over that may start closed: open it until the tab is really there.
      await expect(async () => {
        const open = (await chat.count()) > 0 && await chat.evaluate((el) => { // (a phone's closed drawer isn't rendered at all)
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.left < window.innerWidth && r.right > 0; // a closed slide-over sits entirely off-screen
        });
        if (!open) await p.getByRole("button", { name: "AI Assistant" }).first().click();
        await expect(chat).toBeInViewport({ timeout: 1500 });
      }).toPass({ timeout: 15_000 });
      await chat.click();
      await p.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
      await expect(p.getByRole("heading", { name: "Assistant", exact: true })).toBeVisible();
      await expect(p.getByLabel("Message the assistant")).toBeVisible();
    },
  },
  {
    name: "toast",
    path: "/repo/repo_billing",
    ready: async (p) => {
      await p.getByRole("button", { name: "Open in Workspace", exact: true }).first().click();
      await expect(p.locator(".monaco-editor .view-lines").first()).toBeVisible();
      await expect(async () => {
        await p.locator(".monaco-editor .view-lines").first().click();
        expect(await p.evaluate(() => !!document.activeElement?.closest(".monaco-editor"))).toBe(true);
      }).toPass();
      await p.keyboard.type(" "); // an edit, so Save has something to save (mock mode: nothing leaves the browser)
      await p.keyboard.press("Control+s");
      await expect(p.getByText(/^Saved /).first()).toBeVisible();
    },
  },
];

export async function open(page: Page, def: PageDef) {
  if (def.signedOut) await page.goto(def.path);
  else await gotoSignedIn(page, def.path, { ...(def.onboarded === false && { onboarded: false }), ...(def.admin && { admin: true }) });
  await def.ready(page);
}
