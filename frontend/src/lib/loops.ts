"use client";

// Infinite animations (the sign-in colour field, the slide label, skeleton shimmer, the scan ring) run only where someone can
// see them: globals.css pauses every animation while <html> has data-hidden (the tab is in the background) and every animation
// inside an element with data-offscreen. One IntersectionObserver serves every looping element; nothing listens to scroll.

import { useEffect, type RefObject } from "react";

let observer: IntersectionObserver | null = null;

function shared() {
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) e.target.toggleAttribute("data-offscreen", !e.isIntersecting);
  });
  return observer;
}

/** Pause `ref`'s animations (and its children's) while it is off screen. */
export function useLoop(ref: RefObject<Element | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const o = shared();
    o.observe(el);
    return () => {
      o.unobserve(el);
      el.removeAttribute("data-offscreen");
    };
  }, [ref]);
}

/** Once, at the root: data-hidden on <html> while the tab is hidden. Returns the cleanup. */
export function watchTabVisibility() {
  const root = document.documentElement;
  const sync = () => root.toggleAttribute("data-hidden", document.visibilityState === "hidden");
  sync();
  document.addEventListener("visibilitychange", sync);
  return () => document.removeEventListener("visibilitychange", sync);
}
