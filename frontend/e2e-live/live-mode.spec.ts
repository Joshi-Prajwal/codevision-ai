import { test, expect, type Page, type Route } from "@playwright/test";

// Live mode, rendered: the live build (no mock mode in it) against an API answered here. A new account with no repositories
// sees one honest first-run state, Add repository has two sources, and no screen says Sample, Demo, Pre-scanned or mock.

const API = "https://api.example.invalid";
const ME = {
  id: "u_live", name: "Live Tester", email: "live@example.test", avatar_url: null, provider: "github", github_login: "livetester",
  github_connected: true, github_private_access: true, onboarded: true, terms: { current: "1", accepted: "1" },
};
const MOCK_ONLY = /sample|demo|pre-scanned|mock mode|mock/i;

async function fakeApi(page: Page, seen: string[]) {
  await page.route(`${API}/**`, async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    seen.push(`${req.method()} ${url.pathname}`);
    const cors = { "access-control-allow-origin": new URL(page.url() || "http://localhost:3210").origin, "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type, x-confirm-delete", "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown, status = 200) => route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(body) });
    const p = url.pathname;
    if (p === "/auth/me") return json(ME);
    if (p === "/repos") return json({ repos: [], queue: [] });
    if (p === "/settings") return json({ "workbench.tourDone": true });
    if (p === "/github/repos") return json([]);
    if (p === "/history") return json([]);
    if (p === "/ai/status") return json({ mode: "cloud", ready: true });
    return json({ detail: "Not Found" }, 404);
  });
}

test("a new live account: one first-run state, two sources, and nothing that is mock mode", async ({ page }) => {
  const seen: string[] = [];
  await page.addInitScript(() => localStorage.setItem("cv-theme", "dark"));
  await page.goto("/login");
  await fakeApi(page, seen);
  await page.goto("/home");
  await expect(page.getByText("Add your first repository", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.body.innerText)).not.toMatch(MOCK_ONLY);
  await page.locator("main").getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await expect(dialog.getByRole("tab")).toHaveText(["My Repos", "Paste Any Repo"]);
  expect(await dialog.innerText()).not.toMatch(MOCK_ONLY);
  await page.keyboard.press("Escape");
  for (const path of ["/workspace", "/security", "/history", "/settings?section=all"]) {
    await page.goto(path);
    await page.waitForLoadState("load");
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => document.body.innerText), path).not.toMatch(MOCK_ONLY);
  }
  // It talked to the API (live mode), and never to a demo or sample route.
  expect(seen.some((s) => s === "GET /auth/me")).toBe(true);
  expect(seen.filter((s) => /\/demo|\/samples/.test(s))).toEqual([]);
});
