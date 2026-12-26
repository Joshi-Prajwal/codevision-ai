"use client";

import { useRef } from "react";
import { useLoop } from "@/lib/loops";

/** The sign-in page's calm background: two soft glows drifting slowly (globals.css .color-field). Decorative; paused off screen
 *  and in a background tab, still with reduced motion or reduced transparency, absent at Glass 0. */
export function ColorField() {
  const ref = useRef<HTMLDivElement>(null);
  useLoop(ref);
  return (
    <div ref={ref} aria-hidden className="color-field" data-testid="color-field">
      <span />
      <span />
    </div>
  );
}
