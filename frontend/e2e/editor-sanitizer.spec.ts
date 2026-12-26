import { expect, focusEditor, gotoSignedIn, openRepoInWorkspace, test } from "./fixtures";

// The editor's own HTML sanitizer (DOMPurify) is swapped for the installed one when the editor is copied (scripts/copy-monaco.mjs).
// A hover with HTML in it goes through that sanitizer: harmless markup shows, and nothing that runs code is left.
test("HTML in an editor hover is sanitised: markup stays, scripts and handlers go", async ({ page, consoleProblems }) => {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await focusEditor(page);
  await page.evaluate(() => {
    const { monaco } = window as unknown as { monaco: typeof import("monaco-editor") };
    const html = '<b>kept</b><img src="x" onerror="window.hoverRan = true"><script>window.hoverRan = true</scr' + 'ipt><a href="javascript:window.hoverRan = true">link</a>';
    monaco.languages.registerHoverProvider("*", { provideHover: () => ({ contents: [{ value: html, supportHtml: true }] }) });
  });
  await page.keyboard.press("Control+Home");
  await page.evaluate(() => (window as unknown as { monaco: typeof import("monaco-editor") }).monaco.editor.getEditors()[0].trigger("test", "editor.action.showHover", {}));
  const hover = page.locator(".monaco-hover").filter({ hasText: "kept" }).first();
  await expect(hover.locator("b")).toHaveText("kept");
  const left = await hover.evaluate((el) => ({
    scripts: el.querySelectorAll("script").length,
    handlers: [...el.querySelectorAll("*")].filter((n) => n.getAttributeNames().some((a) => a.startsWith("on"))).length,
    javascript: el.querySelectorAll('[href^="javascript:"]').length,
  }));
  expect(left).toEqual({ scripts: 0, handlers: 0, javascript: 0 });
  expect(await page.evaluate(() => "hoverRan" in window)).toBe(false);
  // Some Chromium versions report the handler while the sanitizer parses the text in its own document, before it removes it (a bare
  // DOMParser call does the same). The checks above prove it never reached the page; any other problem still fails the test.
  const other = consoleProblems.filter((p) => !p.startsWith("[error] Executing inline event handler violates the following Content Security Policy"));
  consoleProblems.splice(0, consoleProblems.length, ...other);
});
