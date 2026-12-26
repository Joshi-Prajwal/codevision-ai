"use client";

import { useRef, type CSSProperties } from "react";
import { useLoop } from "@/lib/loops";
import { cn } from "@/lib/cn";

/** A placeholder line with a soft shimmer (transform only). The shimmer pauses off screen and in a background tab. */
export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLoop(ref);
  return (
    <span ref={ref} aria-hidden style={style} className={cn("relative block overflow-hidden rounded-sm bg-hover", className)}>
      <span className="absolute inset-0 w-1/2 animate-shimmer bg-linear-to-r from-transparent via-active to-transparent" />
    </span>
  );
}
