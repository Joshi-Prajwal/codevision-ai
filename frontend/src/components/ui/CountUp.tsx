"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { cn } from "@/lib/cn";

/**
 * An integer whose digits roll to their value, by transform only (globals.css .roll). With `animate` it rolls up from 0 the
 * first time it shows; every later change rolls from the old value to the new one. Instant with reduced motion. The digits are
 * drawn by CSS, so the page's text is the value once, for screen readers and for copy.
 */
export function CountUp({ value, className, animate = true }: { value: number; className?: string; animate?: boolean }) {
  const [shown, setShown] = useState(animate ? 0 : value);
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(value));
    return () => cancelAnimationFrame(id);
  }, [value]);
  const now = String(Math.max(0, Math.round(shown)));
  const width = Math.max(now.length, String(Math.max(0, Math.round(value))).length);
  const digits = now.padStart(width, " ").split("");
  return (
    <span className={cn("font-mono leading-none tabular-nums", className)}>
      <span aria-hidden className="roll">
        {digits.map((c, i) => (
          <span key={width - i} className="roll-digit" data-blank={c === " " || undefined} style={{ "--d": c === " " ? 0 : Number(c) } as CSSProperties} />
        ))}
      </span>
      <span className="sr-only">{value}</span>
    </span>
  );
}
