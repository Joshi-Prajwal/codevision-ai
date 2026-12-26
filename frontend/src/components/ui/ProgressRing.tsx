"use client";

import { useRef } from "react";
import { useLoop } from "@/lib/loops";
import { cn } from "@/lib/cn";

const tones = { ai: "text-ai", warning: "text-warning", info: "text-info", success: "text-success", error: "text-error", muted: "text-muted" };

/**
 * A scan's progress as a ring. The arc shows how far it is and moves in steps (the stroke never animates); while it runs a short
 * gleam turns around it (transform only, paused off screen and in a background tab, still with reduced motion).
 */
export function ProgressRing({ value, label, tone = "muted", size = 28, className }: { value: number; label: string; tone?: keyof typeof tones; size?: number; className?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  useLoop(ref);
  const r = 8;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(100, value));
  return (
    <svg
      ref={ref}
      viewBox="0 0 20 20"
      width={size}
      height={size}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v)}
      className={cn("shrink-0 -rotate-90", className)}
    >
      <circle cx="10" cy="10" r={r} fill="none" strokeWidth="2.5" className="stroke-current text-border" />
      {v > 0 && <circle cx="10" cy="10" r={r} fill="none" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${(v / 100) * c} ${c}`} className={cn("stroke-current", tones[tone])} />}
      <g className="ring-spin" data-testid="ring-gleam">
        <circle cx="10" cy="10" r={r} fill="none" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${c * 0.1} ${c}`} className="stroke-current text-text opacity-25" />
      </g>
    </svg>
  );
}
