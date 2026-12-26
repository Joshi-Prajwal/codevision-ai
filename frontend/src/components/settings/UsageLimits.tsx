"use client";

import { Badge } from "@/components/ui";
import { localizeTimes } from "@/lib/format";
import { cn } from "@/lib/cn";
import type { UsageLimits, UsageWindow } from "@/lib/types";

// The plan and the usage limits (Settings → Usage and limits). Each lane has a rolling 5-hour and a weekly window; a ring
// shows what is left, and the state is said in words too, never by colour alone. Thresholds: 20 % or less is low (warning),
// 10 % or less is almost used up (error).

export type LimitLevel = "ok" | "low" | "critical" | "out";

export const limitLevel = (pct: number): LimitLevel => (pct <= 0 ? "out" : pct <= 10 ? "critical" : pct <= 20 ? "low" : "ok");

const LEVEL: Record<LimitLevel, { tone: "neutral" | "warning" | "error"; text: string | null; ring: string; figure: string }> = {
  ok: { tone: "neutral", text: null, ring: "text-muted", figure: "text-text" },
  low: { tone: "warning", text: "Running low", ring: "text-warning", figure: "text-warning" },
  critical: { tone: "error", text: "Almost used up", ring: "text-error", figure: "text-error" },
  out: { tone: "error", text: "Used up", ring: "text-error", figure: "text-error" },
};

const tokens = (n: number) => n.toLocaleString("en-US");
const pct = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)}%`;
export const resetsAt = (iso: string | null) => (iso ? localizeTimes(iso) : null);

/** The lowest window of the limits: what the status bar's notice is about. */
export function lowestWindow(limits: UsageLimits): { lane: string; window: UsageWindow } | null {
  let out: { lane: string; window: UsageWindow } | null = null;
  for (const lane of limits.lanes) for (const w of lane.windows) if (!out || w.percentRemaining < out.window.percentRemaining) out = { lane: lane.label, window: w };
  return out;
}

function Ring({ value, level }: { value: number; level: LimitLevel }) {
  const r = 22;
  const c = 2 * Math.PI * r;
  const left = Math.max(0, Math.min(100, value));
  return (
    <svg viewBox="0 0 56 56" className="size-14 shrink-0 -rotate-90" aria-hidden>
      <circle cx="28" cy="28" r={r} fill="none" strokeWidth="6" className="stroke-current text-border" />
      {left > 0 && (
        <circle
          cx="28"
          cy="28"
          r={r}
          fill="none"
          strokeWidth="6"
          strokeLinecap="round"
          strokeDasharray={`${(left / 100) * c} ${c}`}
          className={cn("ring-in stroke-current", LEVEL[level].ring)}
        />
      )}
    </svg>
  );
}

function WindowMeter({ id, w }: { id: string; w: UsageWindow }) {
  const level = limitLevel(w.percentRemaining);
  const meta = LEVEL[level];
  const name = w.window === "5h" ? "5-hour limit remaining" : "Weekly limit remaining";
  const when = resetsAt(w.resetsAt);
  return (
    <div className="flex min-w-0 items-center gap-4 px-5 py-4" role="group" aria-labelledby={`${id}-name`} aria-describedby={`${id}-detail`}>
      <Ring value={w.percentRemaining} level={level} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span id={`${id}-name`} className="text-callout text-muted">
          {name}
        </span>
        <span className="flex flex-wrap items-center gap-2">
          <span className={cn("font-mono text-title-2 leading-tight font-semibold tabular-nums", meta.figure)}>{pct(w.percentRemaining)}</span>
          {meta.text && <Badge tone={meta.tone}>{meta.text}</Badge>}
        </span>
        <span id={`${id}-detail`} className="text-caption text-dim">
          <span className="font-mono tabular-nums">
            {tokens(w.used)} / {tokens(w.limit)}
          </span>{" "}
          tokens used · {when ? `resets at ${when}` : "nothing used yet"}
        </span>
      </div>
    </div>
  );
}

export function UsageLimitsPanels({ limits }: { limits: UsageLimits }) {
  return (
    <>
      <section aria-labelledby="usage-plan-title" className="animate-rise flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-surface px-5 py-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 id="usage-plan-title" className="text-body font-medium">
            Plan: {limits.plan}
          </h3>
          <p className="text-callout text-muted">Every account is on the free beta. There is no billing, and nothing to upgrade.</p>
        </div>
        <Badge tone="neutral">{limits.plan}</Badge>
      </section>
      {limits.lanes.map((lane) => {
        const out = lane.windows.find((w) => w.percentRemaining <= 0);
        return (
          <section key={lane.lane} aria-labelledby={`usage-lane-${lane.lane}`} className="animate-rise divide-y divide-border rounded-md border border-border bg-surface">
            <div className="px-5 pt-4 pb-3">
              <h3 id={`usage-lane-${lane.lane}`} className="text-body font-medium">
                {lane.label}
              </h3>
              <p className="text-callout text-muted">
                {lane.lane === "scan"
                  ? "Model tokens for code review, security scans, explanations, fixes and chat about your code."
                  : "Model tokens for the chat assistant."}{" "}
                Rolling windows: tokens count until they are 5 hours or 7 days old.
              </p>
            </div>
            <div className="grid divide-border max-sm:divide-y sm:grid-cols-2 sm:divide-x">
              {lane.windows.map((w) => (
                <WindowMeter key={w.window} id={`usage-${lane.lane}-${w.window}`} w={w} />
              ))}
            </div>
            {out && (
              <p role="status" className="px-5 py-3 text-callout text-text">
                You&apos;ve used your {out.label} {lane.label} limit
                {out.resetsAt ? `. It resets at ${resetsAt(out.resetsAt)}` : ""}.{" "}
                {lane.lane === "scan"
                  ? "Until then no model calls are made for scans, explanations or fixes; the deterministic rules still run."
                  : "Until then the assistant can't answer."}
              </p>
            )}
          </section>
        );
      })}
    </>
  );
}
