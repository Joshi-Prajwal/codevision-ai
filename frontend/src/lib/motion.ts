/** True when the OS asks for reduced motion or the user turned on Settings → Reduce motion. */
export const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  (document.documentElement.dataset.reduceMotion === "true" || window.matchMedia("(prefers-reduced-motion: reduce)").matches);
