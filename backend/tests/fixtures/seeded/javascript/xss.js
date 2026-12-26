// Planted: DOM XSS (CWE-79). Covered by the deterministic rules (js-inner-html).
export function render(el, userInput) {
  el.innerHTML = userInput; // BUG: untrusted text parsed as HTML
}
