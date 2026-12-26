import { readFileSync } from "node:fs";
import { test, expect, gotoSignedIn } from "./fixtures";

// A button that has just been enabled must show its real colours at once. The shortcut dialog's Save is disabled (50 % opacity)
// until keys are pressed; when its opacity was part of the button's transition, anything measuring in the frame after the
// keypress saw it half-transparent: white on #80b8f1, 1.76:1. It failed the dialog's contrast test twice on a busy machine
// (light theme). axe here runs in the same task as the keypress, before any animation frame, which is the worst case.

const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

for (const theme of ["light", "dark"] as const) {
  for (const reduced of [true, false]) {
    test(`the shortcut dialog's Save is at full opacity and passes contrast the moment it is enabled (${theme}${reduced ? ", reduced motion" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await gotoSignedIn(page, "/settings?section=keyboard");
      await page.getByRole("button", { name: /^Change the shortcut for Toggle AI panel/ }).click();
      await page.addScriptTag({ content: axeSource });
      await page.getByRole("dialog").getByRole("textbox").focus();
      // The dialog fades in for 280 ms, and everything in it is paler until then (4.35:1 at 95 %). This test is about the button alone.
      await page.getByRole("dialog").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      const save = page.getByRole("dialog").getByRole("button", { name: "Save", exact: true });
      await expect(save).toBeDisabled(); // nothing pressed yet
      const out = await page.evaluate(async () => {
        const box = document.querySelector('dialog[open] [role="textbox"]') as HTMLElement;
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 0)); // React has rendered the new state; no animation frame has run yet
        const button = [...document.querySelectorAll("dialog[open] button")].find((b) => /^Save/.test(b.textContent ?? "")) as HTMLButtonElement;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const r = await (window as any).axe.run("dialog[open]", { runOnly: ["color-contrast"] });
        return { disabled: button.disabled, opacity: getComputedStyle(button).opacity, violations: r.violations.flatMap((v: { nodes: { target: unknown[]; any: { data?: { contrastRatio?: number } }[] }[] }) => v.nodes.map((n) => `${n.target.join(" ")} ${n.any[0]?.data?.contrastRatio}`)) };
      });
      expect(out.disabled).toBe(false);
      expect(out.opacity).toBe("1");
      expect(out.violations).toEqual([]);
    });
  }
}
