import { test, expect, gotoSignedIn, allowScan } from "./fixtures";

// Privacy modes: Cloud / Hybrid / Local in the add, re-scan and repository-settings screens. Sample data has no local model
// server, so Hybrid and Local say calmly that they need one and can't be chosen; ?mock=local pretends one is set up. A private
// repository has no silent default. The local model's other states are in local-hybrid.spec.ts.

test("without a local model, Hybrid and Local say so calmly, can't be chosen, and link to how to connect one", async ({ page }) => {
  await gotoSignedIn(page, "/home");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  const modes = dialog.getByRole("radiogroup", { name: "Privacy mode" });
  await expect(modes.getByRole("radio")).toHaveCount(3);
  await expect(modes.getByText("Needs a local model")).toHaveCount(2); // Hybrid and Local
  await expect(modes.getByRole("radio", { name: /^Hybrid/ })).toBeDisabled();
  await expect(modes.getByRole("radio", { name: /^Local/ })).toBeDisabled();
  await expect(modes.getByRole("radio", { name: /^Cloud/ })).toBeEnabled();
  await expect(dialog.getByText(/not detected/i)).toHaveCount(0);
  // Calm secondary text, never the warning colour.
  const note = modes.getByText("Needs a local model").first();
  expect(await note.evaluate((el) => getComputedStyle(el).color)).toBe(await dialog.getByText("Hybrid and Local need a local model server").evaluate((el) => getComputedStyle(el).color));
  await expect(dialog.getByRole("link", { name: "How to connect one" })).toHaveAttribute("href", "/docs/local-model");
  // A private repository still has no default: Add waits for an explicit choice (Cloud here) and the permission.
  await dialog.getByRole("checkbox", { name: "Select acme/payments-api" }).click();
  await expect(modes.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(dialog.getByText("Private repository: choose where its code may go.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add to queue" })).toBeDisabled();
  await modes.getByRole("radio", { name: /^Cloud/ }).check();
  await allowScan(dialog);
  await expect(page.getByRole("button", { name: "Add to queue" })).toBeEnabled();
});

test("the local model page explains how to connect one, by setting names only", async ({ page }) => {
  await page.goto("/docs/local-model");
  await expect(page.getByRole("heading", { level: 1, name: "Connect a local model" })).toBeVisible();
  await expect(page.getByText("LLM_LOCAL_MODEL")).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/ollama|openai\b|gemini|groq|nvidia|llama/i);
});

test("with a local model: a private repository needs a mode, and Local turns Security off with the reason", async ({ page }) => {
  await gotoSignedIn(page, "/home?mock=local");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  const modes = dialog.getByRole("radiogroup", { name: "Privacy mode" });
  await expect(modes.getByText("Connected")).toHaveCount(2);
  await dialog.getByRole("checkbox", { name: "Select acme/payments-api" }).click();
  await expect(modes.getByRole("radio", { checked: true })).toHaveCount(0);
  await modes.getByRole("radio", { name: /^Local/ }).check();
  await expect(dialog.getByText(/Code stays with CodeVision/)).toBeVisible();
  const security = dialog.getByRole("radiogroup", { name: "Engines" }).getByRole("radio", { name: /Code Review \+ Security/ });
  await expect(security).toBeDisabled();
  await expect(dialog.getByText("Off in Local mode: the local model can't serve the security engine")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add to queue" })).toBeDisabled(); // permission not confirmed yet
  await allowScan(dialog);
  await expect(page.getByRole("button", { name: "Add to queue" })).toBeEnabled();
});

test("Hybrid offers the private-code cloud steps choice; Paste Any Repo starts from the default mode", async ({ page }) => {
  await gotoSignedIn(page, "/home?mock=local");
  await page.getByRole("button", { name: "Add repository" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("tab", { name: "Paste Any Repo" }).click();
  const modes = dialog.getByRole("radiogroup", { name: "Privacy mode" });
  await expect(modes.getByRole("radio", { name: /Cloud/ })).toBeChecked();
  await modes.getByRole("radio", { name: /Hybrid/ }).check();
  await expect(dialog.getByRole("checkbox", { name: /Allow cloud steps for private code/ })).toBeVisible();
});

test("Repository settings save a privacy mode and the re-scan dialog uses it", async ({ page }) => {
  await gotoSignedIn(page, "/repo/repo_docs?mock=local");
  const panel = page.getByRole("region", { name: "Privacy mode" });
  await panel.getByRole("radio", { name: /^Local/ }).check();
  await panel.getByRole("button", { name: "Save mode" }).click();
  await expect(page.getByText("Privacy mode saved")).toBeVisible();
  await page.getByRole("button", { name: "Re-scan" }).click();
  const dialog = page.getByRole("dialog", { name: /Re-scan/ });
  await expect(dialog.getByRole("radiogroup", { name: "Privacy mode" }).getByRole("radio", { name: /^Local/ })).toBeChecked();
});

test("the assistant's mode picker: Hybrid and Local need a local model, Cloud is the default, no model name", async ({ page }) => {
  await gotoSignedIn(page, "/workspace");
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  const picker = page.getByRole("button", { name: /^Mode: / });
  await expect(picker).toHaveText(/^Cloud · Balanced/);
  await picker.click();
  const menu = page.getByRole("menu", { name: /^Mode: / });
  for (const m of ["Hybrid", "Local"]) {
    const item = menu.getByRole("menuitemradio", { name: new RegExp(`^${m}`) });
    await expect(item).toHaveAttribute("aria-disabled", "true");
    await expect(item).toContainText("Needs a local model");
  }
  await expect(menu.getByRole("menuitemradio", { name: /^Cloud/ })).toHaveAttribute("aria-checked", "true");
  await expect(menu.getByRole("menuitem", { name: "How to connect a local model" })).toBeVisible();
  expect(await menu.innerText()).not.toMatch(/model-|gpt|claude|gemini|llama|qwen|openai|anthropic|nvidia|groq/i);
});
