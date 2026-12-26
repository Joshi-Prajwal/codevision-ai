// Clean: no planted bug. The deterministic rules must report NOTHING here (false-positive check).
import crypto from "crypto";

export function digest(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex"); // a content digest, not a password
}

export function render(el: HTMLElement, text: string): void {
  el.textContent = text; // safe: text, not HTML
}
