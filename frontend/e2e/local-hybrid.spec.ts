import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow } from "./fixtures";

// Local and Hybrid as the app shows them: the local model's three states in every place a mode is chosen, the Settings card, the
// summary line of a scan, a scan waiting for the model, and the security banner. `?mock=local…` stands in for the server's answers
// (services/api.ts, mockLocal). No model name, provider or address may reach a page.

const FORBIDDEN = /ollama|lm ?studio|llama|qwen|gemma|mistral|gpt|openai|claude|anthropic|gemini|groq|nvidia|kimi|localhost|127\.0\.0\.1|host\.docker|:\d{4,5}\b/i;
const CALM = "Local model not responding. Check that it is running.";

async function addDialog(page: Page, path: string) {
  await gotoSignedIn(page, path);
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  return { dialog, modes: dialog.getByRole("radiogroup", { name: "Privacy mode" }) };
}

async function modeMenu(page: Page, path: string) {
  await gotoSignedIn(page, path);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await page.getByRole("button", { name: /^Mode: / }).click();
  return page.getByRole("menu", { name: /^Mode: / });
}

async function settingsCard(page: Page, flag: string) {
  await gotoSignedIn(page, `/settings?section=analysis&mock=${flag}`);
  const card = page.getByRole("region", { name: "Local model" });
  await expect(card).toBeVisible();
  return card;
}

test("Add repository: a connected model makes Hybrid and Local selectable, with Cloud the default", async ({ page }) => {
  const { modes } = await addDialog(page, "/home?mock=local");
  await expect(modes.getByText("Connected")).toHaveCount(2);
  await expect(modes.getByRole("radio", { name: /^Hybrid/ })).toBeEnabled();
  await expect(modes.getByRole("radio", { name: /^Local/ })).toBeEnabled();
  await expect(modes.getByRole("radio", { name: /^Cloud/ })).toBeChecked();
});

test("Add repository: a model that doesn't respond is said calmly, can't be chosen, and can be checked again", async ({ page }) => {
  const { dialog, modes } = await addDialog(page, "/home?mock=local-down");
  await expect(modes.getByRole("radio", { name: /^Hybrid/ })).toBeDisabled();
  await expect(modes.getByRole("radio", { name: /^Local/ })).toBeDisabled();
  await expect(modes.getByRole("radio", { name: /^Cloud/ })).toBeChecked();
  const note = dialog.getByText(CALM);
  await expect(note).toBeVisible();
  const color = await note.evaluate((el) => getComputedStyle(el).color);
  expect(color).toBe(await dialog.getByText(/^Masked code excerpts go to/).evaluate((el) => getComputedStyle(el).color)); // secondary text, never orange
  await expect(dialog.getByText(/not detected/i)).toHaveCount(0);
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(note).toBeVisible();
});

test("Add repository: nothing configured keeps its calm words and the link", async ({ page }) => {
  const { dialog, modes } = await addDialog(page, "/home");
  await expect(modes.getByText("Needs a local model")).toHaveCount(2);
  await expect(dialog.getByRole("link", { name: "How to connect one" })).toHaveAttribute("href", "/docs/local-model");
  await expect(dialog.getByRole("button", { name: "Check again" })).toHaveCount(0);
});

test("Add repository: with a small context Security says why, and Code Review stays", async ({ page }) => {
  const { dialog, modes } = await addDialog(page, "/home?mock=local-small");
  await modes.getByRole("radio", { name: /^Hybrid/ }).check();
  const engines = dialog.getByRole("radiogroup", { name: "Engines" });
  await expect(engines.getByRole("radio", { name: /Code Review \+ Security/ })).toBeDisabled();
  await expect(engines.getByText("The security engine needs a larger local model context")).toBeVisible();
  await expect(engines.getByRole("radio", { name: /Code Review only/ })).toBeChecked();
});

test("Add repository: with a large context Security stays available in Hybrid", async ({ page }) => {
  const { dialog, modes } = await addDialog(page, "/home?mock=local-large");
  await modes.getByRole("radio", { name: /^Hybrid/ }).check();
  await expect(dialog.getByRole("radiogroup", { name: "Engines" }).getByRole("radio", { name: /Code Review \+ Security/ })).toBeEnabled();
});

for (const [flag, enabled, note] of [
  ["local", true, "Connected"],
  ["local-down", false, CALM],
] as const) {
  test(`the assistant's mode picker with ${flag}: the same states, the same words`, async ({ page }) => {
    const menu = await modeMenu(page, `/workspace?mock=${flag}`);
    for (const m of ["Hybrid", "Local"]) {
      const item = menu.getByRole("menuitemradio", { name: new RegExp(`^${m}`) });
      await expect(item).toContainText(note);
      if (enabled) await expect(item).not.toHaveAttribute("aria-disabled", "true");
      else await expect(item).toHaveAttribute("aria-disabled", "true");
    }
    await expect(menu.getByRole("menuitem", { name: "Check again" })).toHaveCount(enabled ? 0 : 1);
    expect(await menu.innerText()).not.toMatch(FORBIDDEN);
  });
}

test("Settings: the card shows a connected model's status, response time and context size", async ({ page }) => {
  const card = await settingsCard(page, "local");
  await expect(card.getByText("Connected")).toBeVisible();
  await expect(card.getByText("42 ms")).toBeVisible();
  await expect(card.getByText("Medium")).toBeVisible();
  expect(await card.innerText()).not.toMatch(FORBIDDEN);
});

test("Settings: Test connection says what it does and asks once, then reports", async ({ page }) => {
  const card = await settingsCard(page, "local");
  await card.getByRole("button", { name: "Test connection" }).click();
  const ask = page.getByRole("dialog", { name: "Test the connection?" });
  await expect(ask.getByText(/one tiny request/)).toBeVisible();
  await ask.getByRole("button", { name: "Run the test" }).click();
  await expect(ask).toBeHidden();
  await expect(card.getByRole("status")).toHaveText("It works, tools included.");
});

test("Settings: a model without tools, and a failing test, say so", async ({ page }) => {
  for (const [flag, words] of [
    ["local-notools", /works without tools/],
    ["local-failing", /did not answer in time/],
  ] as const) {
    const card = await settingsCard(page, flag);
    await card.getByRole("button", { name: "Test connection" }).click();
    await page.getByRole("dialog", { name: "Test the connection?" }).getByRole("button", { name: "Run the test" }).click();
    await expect(card.getByRole("status")).toHaveText(words);
  }
});

test("Settings: a model that doesn't respond can't be tested, and says so calmly", async ({ page }) => {
  const card = await settingsCard(page, "local-down");
  await expect(card.getByText("Not responding", { exact: true })).toBeVisible();
  await expect(card.getByText(CALM)).toBeVisible();
  await expect(card.getByRole("button", { name: "Test connection" })).toBeDisabled();
  await card.getByRole("button", { name: "Check again" }).click();
  await expect(card.getByText(CALM)).toBeVisible();
});

test("Settings: with no model set up the card links to how to connect one", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=analysis");
  const card = page.getByRole("region", { name: "Local model" });
  await expect(card.getByText("Not set up")).toBeVisible();
  await expect(card.getByRole("link", { name: "How to connect one" })).toHaveAttribute("href", "/docs/local-model");
});

test("a Hybrid scan shows where its steps ran: counts only", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local-hybrid");
  await expect(page.getByText("Analysed locally: 14 steps. Sent to the cloud as masked excerpts: 3 steps.")).toBeVisible();
  await expect(page.getByText(/Verifier: 3 findings checked, 1 doubtful/)).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(FORBIDDEN);
});

test("a held Hybrid scan offers Retry and Run in Cloud, and neither happens by itself", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local-waiting");
  const held = page.getByRole("region", { name: "Waiting for local model" });
  await expect(held.getByText(/Nothing was sent to the cloud/)).toBeVisible();
  await expect(held.getByRole("button", { name: "Retry" })).toBeEnabled();
  await held.getByRole("button", { name: "Run in Cloud" }).click();
  await expect(held).toBeHidden();
});

test("a held Local scan has no way to the cloud", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local-waiting-local");
  const held = page.getByRole("region", { name: "Waiting for local model" });
  await expect(held.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(held.getByRole("button", { name: "Run in Cloud" })).toHaveCount(0);
});

test("Retry while the model is still down keeps the scan waiting and says why", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local-waiting-down");
  const held = page.getByRole("region", { name: "Waiting for local model" });
  await held.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("The scan is still waiting")).toBeVisible();
  await expect(held).toBeVisible();
});

test("Retry resumes a held scan, by keyboard alone", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local-waiting-local");
  const retry = page.getByRole("region", { name: "Waiting for local model" }).getByRole("button", { name: "Retry" });
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(retry).toBeHidden();
});

test("a scan the security engine couldn't run on says so, and that it isn't clean", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local-small-scan");
  const banner = page.getByRole("region", { name: "Security engine" });
  await expect(banner.getByText(/The security engine needs a larger local model context/)).toBeVisible();
  await expect(banner.getByText(/not a clean result/)).toBeVisible();
});

test("the local model page names no model, provider or address, and covers what it must", async ({ page }) => {
  await page.goto("/docs/local-model");
  const main = page.locator("main");
  for (const name of ["LLM_LOCAL_MODEL", "LLM_LOCAL_API_BASE", "LLM_LOCAL_API_KEY", "LLM_LOCAL_CONTEXT_TOKENS", "LLM_LOCAL_TIMEOUT_SECONDS", "LLM_LOCAL_MAX_CONCURRENCY"]) await expect(main.getByText(name, { exact: true })).toBeVisible();
  for (const heading of ["What a local model server must offer", "Windows notes", "What Hybrid sends to the cloud", "What never leaves your machine", "What to expect"]) await expect(main.getByRole("heading", { name: heading })).toBeVisible();
  const text = (await main.innerText()).replace(/host\.docker\.internal/, "");
  expect(text).not.toMatch(FORBIDDEN);
});

for (const theme of ["dark", "light"] as const) {
  for (const contrast of ["no-preference", "more"] as const) {
    test(`the new states pass axe in ${theme}, contrast ${contrast}, at 1440 and 390 px`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme, contrast, reducedMotion: "reduce" });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      for (const path of ["/repo/repo_docs?mock=local-waiting", "/repo/repo_docs?mock=local-hybrid", "/repo/repo_docs?mock=local-small-scan", "/settings?section=analysis&mock=local-down", "/settings?section=analysis&mock=local"]) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await gotoSignedIn(page, path);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
          expect(await horizontalOverflow(page), `${path} at ${width}px`).toBe(0);
          await page.setViewportSize({ width, height: 3000 });
          const { violations } = await new AxeBuilder({ page }).analyze();
          const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
          expect(bad, `${path} at ${width}px\n${bad.join("\n")}`).toEqual([]);
        }
      }
    });
  }
}

test("the Add repository dialog passes axe with a model that doesn't respond, at 390 px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { dialog } = await addDialog(page, "/home?mock=local-down");
  await expect(dialog.getByText(CALM)).toBeVisible();
  expect(await horizontalOverflow(page)).toBe(0);
  await page.setViewportSize({ width: 390, height: 3000 });
  const { violations } = await new AxeBuilder({ page }).include("dialog[open]").analyze();
  expect(violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
});
