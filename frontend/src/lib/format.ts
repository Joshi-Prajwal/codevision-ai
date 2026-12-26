import type { Severity, SeverityCounts } from "./types";

/** "just now", "4m ago", "2h ago", "3d ago", "2w ago". */
let absoluteDates = false;
/** Settings → Workbench → Date format, set by the settings store: "absolute" makes timeAgo() write the local date and time. */
export const setDateFormat = (format: "relative" | "absolute") => {
  absoluteDates = format === "absolute";
};

export function timeAgo(iso: string, now = Date.now()): string {
  if (absoluteDates) return localDateTime(iso);
  const min = Math.floor((now - new Date(iso).getTime()) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return `${Math.floor(d / 7)}w ago`;
}

// ── Times: the one shared formatter ─────────────────────────────────────────
// Stored and API values are UTC (ISO 8601). Everything the UI shows is in the viewer's own time zone, formatted here.
// `timeZone` is for tests only; the UI always leaves it out (the browser's zone).

type Parts = Record<"year" | "month" | "day" | "hour" | "minute" | "second", string>;

function parts(at: string | number | Date, timeZone?: string): Parts {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  return Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value])) as Parts;
}

/** 24-hour clock in the viewer's time zone, e.g. "14:32". */
export const clockTime = (iso: string | number, timeZone?: string) => {
  const p = parts(iso, timeZone);
  return `${p.hour}:${p.minute}`;
};

/** "14:32:07" in the viewer's time zone (logs). */
export const clockSeconds = (at: string | number, timeZone?: string) => {
  const p = parts(at, timeZone);
  return `${p.hour}:${p.minute}:${p.second}`;
};

/** "2026-10-08" in the viewer's time zone: the calendar day the instant falls on there. */
export const localDay = (iso: string | number, timeZone?: string) => {
  const p = parts(iso, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
};

/** "2026-10-08 14:32" in the viewer's time zone. */
export const localDateTime = (iso: string | number, timeZone?: string) => `${localDay(iso, timeZone)} ${clockTime(iso, timeZone)}`;

/** The viewer's UTC offset at that instant, e.g. "UTC+05:30", "UTC-07:00", "UTC+00:00". */
export function utcOffset(iso: string | number, timeZone?: string): string {
  const p = parts(iso, timeZone);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const min = Math.round((asUtc - Math.floor(new Date(iso).getTime() / 1000) * 1000) / 60000);
  const sign = min < 0 ? "-" : "+";
  const a = Math.abs(min);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

/** "2026-10-08 14:32 (UTC+05:30)": local, with the offset marked (error details a person may compare with server logs). */
export const localWithOffset = (iso: string | number, timeZone?: string) => `${localDateTime(iso, timeZone)} (${utcOffset(iso, timeZone)})`;

// An ISO 8601 instant in a message the server wrote (it always writes UTC: "Z" or an offset).
const INSTANT = /\b(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})/g;

// Free text the server writes (never code, file contents or diffs, and never a field that is only a timestamp).
const MESSAGE_KEYS = new Set(["message", "error", "note", "reason", "why", "detail"]);
const ONLY_INSTANT = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

/** A server payload with the instants inside its messages shown in the viewer's time zone (API values stay UTC). */
export function localizeMessages<T>(value: T, now: number = Date.now()): T {
  if (Array.isArray(value)) return value.map((v) => localizeMessages(v, now)) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = typeof v === "string" ? (MESSAGE_KEYS.has(k) && !ONLY_INSTANT.test(v) ? localizeTimes(v, now) : v) : localizeMessages(v, now);
  }
  return out as T;
}

/**
 * A server message with every instant in it shown in the viewer's time zone: "until 2026-10-08T14:05Z" reads
 * "until 19:35" in India, with the day added when it isn't today there ("until 9 Oct 01:05").
 */
export function localizeTimes(text: string, now: number = Date.now(), timeZone?: string): string {
  return text.replace(INSTANT, (whole) => {
    const at = new Date(whole);
    if (Number.isNaN(at.getTime())) return whole;
    const time = clockTime(at.getTime(), timeZone);
    if (localDay(at.getTime(), timeZone) === localDay(now, timeZone)) return time;
    const day = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" }).format(at);
    return `${day} ${time}`;
  });
}

/** 2150 KB → "2.1 MB", 96 KB → "96 KB". */
export const formatSize = (kb: number) => (kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`);

export const formatCount = (n: number) => n.toLocaleString("en-US");

export const greeting = (hour = new Date().getHours()) =>
  hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

export const totalFindings = (c: SeverityCounts) => SEVERITY_ORDER.reduce((sum, s) => sum + c[s], 0);

/** Severities present, most severe first (for the small dots next to a count). */
export const presentSeverities = (c: SeverityCounts, max = 3) => SEVERITY_ORDER.filter((s) => c[s] > 0).slice(0, max);


/** The text with every sentence that already appeared earlier in it left out (engines and models often say their first sentence
 * twice; old stored rows are cleaned here, new ones when they are stored). Case, spacing and the closing mark don't matter; very
 * short sentences ("e.g.") are never dropped, and the spacing between the sentences that stay is kept. */
export function dedupeSentences(text: string): string {
  if (!text) return text;
  const parts = text.split(/(?<=[.!?])(\s+)/);
  const seen = new Set<string>();
  let out = "";
  for (let i = 0; i < parts.length; i += 2) {
    const key = parts[i].toLowerCase().split(/\s+/).filter(Boolean).join(" ").replace(/[.!? ]+$/, "");
    if (key.length >= 16 && seen.has(key)) continue;
    seen.add(key);
    out += (out ? parts[i - 1] : "") + parts[i];
  }
  return out;
}
