// What "Attach diagnostic information" sends with feedback: the app version, the browser, the page (its path only), the time,
// and the last few client error messages and API request ids. Masked here (and again by the server): never a token, key,
// cookie, query string or repository code.

const MAX = 10;
const errors: string[] = [];
const requestIds: string[] = [];

const SECRET = [
  /(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(gh[pousr]_|github_pat_|sk-|xox[abp]-|AKIA)[A-Za-z0-9_-]{8,}/g,
  /(\b(?:cookie|cv_session|session|token|authorization|password|secret|api[_-]?key)\s*[:=]\s*)[^\s;,]+/gi,
  /[A-Za-z0-9_-]{32,}/g, // anything long and random-looking
];

/** The text with anything that looks like a secret replaced by dots. */
export function maskText(text: string): string {
  return SECRET.reduce((t, re) => t.replace(re, (whole, prefix?: string) => (typeof prefix === "string" && whole.startsWith(prefix) ? prefix : "") + "••••••••"), text);
}

const push = (list: string[], value: string) => {
  list.push(value);
  if (list.length > MAX) list.shift();
};

/** A failed API call or a client error, kept (masked, clipped) for the next feedback. */
export function recordError(message: string) {
  push(errors, maskText(message).slice(0, 500));
}

export function recordRequestId(id: string | null) {
  if (id && /^[A-Za-z0-9:_-]{1,64}$/.test(id)) push(requestIds, id);
}

if (typeof window !== "undefined") {
  window.addEventListener("error", (e) => recordError(e.message || "Script error"));
  window.addEventListener("unhandledrejection", (e) => recordError(e.reason instanceof Error ? e.reason.message : String(e.reason)));
}

export type Diagnostics = {
  appVersion: string;
  browser: string;
  page: string;
  time: string;
  timeZone: string;
  errors: string[];
  requestIds: string[];
};

export function collectDiagnostics(appVersion: string): Diagnostics {
  return {
    appVersion,
    browser: typeof navigator === "undefined" ? "" : navigator.userAgent.slice(0, 300),
    page: typeof window === "undefined" ? "" : window.location.pathname,
    time: new Date().toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    errors: [...errors],
    requestIds: [...requestIds],
  };
}

// "Report this problem" on an error state: what failed, carried to the feedback form in this tab only (never in the URL).
const PREFILL = "cv-feedback-prefill";

export function setFeedbackPrefill(what: string) {
  try {
    sessionStorage.setItem(PREFILL, maskText(what).slice(0, 1000));
  } catch {}
}

export function takeFeedbackPrefill(): string | null {
  try {
    const v = sessionStorage.getItem(PREFILL);
    sessionStorage.removeItem(PREFILL);
    return v;
  } catch {
    return null;
  }
}
