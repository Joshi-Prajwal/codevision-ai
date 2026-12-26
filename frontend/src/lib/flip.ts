"use client";

// FLIP for a list whose rows change (the admin panel's feedback list): a row that stays slides from where it was to where it is
// now, by transform only; a new row fades in (the first few only). Measured with offsetTop (layout, not the transformed box),
// so a row caught mid-slide is measured right. Nothing moves on the first paint or with reduced motion. Rows carry data-flip="id".

import { useLayoutEffect, useRef, type RefObject } from "react";
import { prefersReducedMotion } from "./motion";

const SPRING = "cubic-bezier(0.25, 1.05, 0.4, 1)";
const MAX_NEW = 6;

export function useFlip(ref: RefObject<HTMLElement | null>, rows: string) {
  const tops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return; // (loading: keep where the rows were, to compare once they are back)
    const next = new Map<string, number>();
    const animate = tops.current.size > 0 && !prefersReducedMotion();
    let added = 0;
    for (const el of box.querySelectorAll<HTMLElement>("[data-flip]")) {
      const id = el.dataset.flip!;
      const top = el.offsetTop;
      next.set(id, top);
      if (!animate) continue;
      const before = tops.current.get(id);
      if (before === undefined) {
        if (added++ < MAX_NEW) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
      } else if (before !== top) {
        el.animate([{ transform: `translateY(${before - top}px)` }, { transform: "none" }], { duration: 240, easing: SPRING });
      }
    }
    tops.current = next;
  }, [ref, rows]);
}
