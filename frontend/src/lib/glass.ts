// The Glass effect setting: how strong the frosted-glass look is, applied to the whole app through one CSS variable.
//
// --glass-level (0 to 1) on <html> drives every glass surface (globals.css). The value is the user's setting
// (workbench.glassEffect, a percentage in fixed steps); what is applied is the *effective* level, which is 0 (fully solid) when
//   - the browser cannot blur what is behind a surface (no backdrop-filter),
//   - forced colours / high contrast is on,
//   - the OS asks for more contrast (Increase contrast), or
//   - the OS asks for reduced transparency and the user has not chosen a level themselves.
// Pure functions first (the checks run them in Node), DOM work after.

export const GLASS_STEPS = [0, 10, 20, 30, 40, 50, 70, 100] as const;
export const GLASS_DEFAULT = 40;
const TOUCHED = "cv-glass-touched";

export interface GlassEnv {
  reducedTransparency: boolean;
  forcedColors: boolean;
  /** prefers-contrast: more (macOS Increase contrast, and browsers that report a high-contrast setting). */
  contrastMore: boolean;
  backdropFilter: boolean;
}

/** The level actually applied for a saved value: 0 to 100. */
export function effectiveGlass(value: number, touched: boolean, env: GlassEnv): number {
  if (!env.backdropFilter || env.forcedColors || env.contrastMore) return 0;
  // Reduced transparency counts as 0 until the user has chosen a level (touched, or any value other than the default).
  if (env.reducedTransparency && !touched && value === GLASS_DEFAULT) return 0;
  return GLASS_STEPS.includes(value as (typeof GLASS_STEPS)[number]) ? value : GLASS_DEFAULT;
}

/** Why the effective level differs from the setting (for the settings screen), or null. */
export function glassOverride(value: number, touched: boolean, env: GlassEnv): string | null {
  if (!env.backdropFilter) return "This browser can't blur what is behind a panel, so every surface is solid.";
  if (env.forcedColors) return "High contrast is on, so every surface is solid.";
  if (env.contrastMore) return "Increase contrast is on, so every surface is solid.";
  if (env.reducedTransparency && effectiveGlass(value, touched, env) === 0 && value !== 0) return "Your system asks for reduced transparency, so surfaces stay solid until you choose a level here.";
  return null;
}

export function glassEnv(): GlassEnv {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return { reducedTransparency: false, forcedColors: false, contrastMore: false, backdropFilter: true };
  const css = typeof CSS !== "undefined" && typeof CSS.supports === "function" ? CSS : null;
  return {
    reducedTransparency: window.matchMedia("(prefers-reduced-transparency: reduce)").matches,
    forcedColors: window.matchMedia("(forced-colors: active)").matches,
    contrastMore: window.matchMedia("(prefers-contrast: more)").matches,
    backdropFilter: css ? css.supports("backdrop-filter", "blur(1px)") || css.supports("-webkit-backdrop-filter", "blur(1px)") : true,
  };
}

export function glassTouched(): boolean {
  try {
    return localStorage.getItem(TOUCHED) === "1";
  } catch {
    return false;
  }
}

/** The user chose a level themselves (the slider, or the settings JSON): from now on reduced transparency no longer overrides it. */
export function markGlassTouched() {
  try {
    localStorage.setItem(TOUCHED, "1");
  } catch {}
}

/** Set the level on <html>. `data-glass="off"` drops the blur layers altogether; `data-glass-set` says the user has a say. */
export function applyGlass(value: number, env: GlassEnv = glassEnv()): number {
  const touched = glassTouched() || value !== GLASS_DEFAULT;
  const level = effectiveGlass(value, touched, env);
  if (typeof document === "undefined") return level;
  const root = document.documentElement;
  root.style.setProperty("--glass-level", String(level / 100));
  if (level === 0) root.dataset.glass = "off";
  else delete root.dataset.glass;
  if (touched) root.dataset.glassSet = "true";
  else delete root.dataset.glassSet;
  return level;
}
