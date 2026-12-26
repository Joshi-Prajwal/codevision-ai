"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The scroll edge effect: put it first inside a scroller. Quiet at rest; a soft fade shows under the top edge only while
 * content is scrolled beneath it. A 1 px sentinel watched by an IntersectionObserver flips data-scrolled when content
 * passes under the edge: no scroll listener and no per-frame work (a scroll-driven animation measured no cheaper).
 */
export function ScrollEdge() {
  const ref = useRef<HTMLSpanElement>(null);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const el = ref.current;
    const scroller = el?.parentElement;
    if (!el || !scroller) return;
    const sentinel = document.createElement("span");
    sentinel.setAttribute("aria-hidden", "true");
    sentinel.style.cssText = "display:block;height:1px;margin-bottom:-1px;pointer-events:none";
    el.after(sentinel);
    const io = new IntersectionObserver(([e]) => setScrolled(!e.isIntersecting), { root: scroller });
    io.observe(sentinel);
    return () => {
      io.disconnect();
      sentinel.remove();
    };
  }, []);
  return <span ref={ref} aria-hidden className="scroll-edge" data-scrolled={scrolled || undefined} />;
}

/** Asks for the calm backdrop glows behind this page (Home, sign-in, terms, onboarding, the 404, page-level empty states). */
export function useGlow() {
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.glow = "";
    return () => {
      delete root.dataset.glow;
    };
  }, []);
}
