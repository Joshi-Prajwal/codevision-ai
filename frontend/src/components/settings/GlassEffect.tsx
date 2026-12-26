"use client";

// Settings → Appearance → Glass effect: a slider with fixed steps and a live preview. The preview uses the same glass
// classes as the app, so what it shows is what the rest of the app does at this level.

import { useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { glassEnv, glassOverride, glassTouched, GLASS_DEFAULT, GLASS_STEPS, type GlassEnv } from "@/lib/glass";

export function GlassSlider({ id, value, onChange }: { id: string; value: number; onChange: (percent: number) => void }) {
  const index = Math.max(0, GLASS_STEPS.indexOf(value as (typeof GLASS_STEPS)[number]));
  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5 sm:w-72">
      <div className="flex items-center gap-3">
        <input
          id={id}
          type="range"
          min={0}
          max={GLASS_STEPS.length - 1}
          step={1}
          value={index}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-help`}
          aria-valuetext={`${GLASS_STEPS[index]} percent`}
          onChange={(e) => onChange(GLASS_STEPS[Number(e.target.value)])}
          className="h-6 min-w-0 flex-1 cursor-pointer accent-(--accent)"
        />
        <output htmlFor={id} className="w-11 shrink-0 text-right font-mono text-body text-text">
          {GLASS_STEPS[index]} %
        </output>
      </div>
      <div className="flex justify-between font-mono text-caption text-muted" aria-hidden>
        {GLASS_STEPS.map((s) => (
          <span key={s} className={cn(s === GLASS_STEPS[index] && "text-text")}>
            {s}
          </span>
        ))}
      </div>
    </div>
  );
}

// The four environment switches as one short string ("reduced transparency, forced colours, increase contrast,
// backdrop-filter"), so the external-store snapshot stays comparable.
const envKey = () => {
  const e = glassEnv();
  return `${+e.reducedTransparency}${+e.forcedColors}${+e.contrastMore}${+e.backdropFilter}`;
};
const subscribeEnv = (on: () => void) => {
  const queries = ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)", "(prefers-contrast: more)"].map((q) => window.matchMedia(q));
  queries.forEach((q) => q.addEventListener("change", on));
  return () => queries.forEach((q) => q.removeEventListener("change", on));
};

/** Why the level in use may differ from the slider (reduced transparency, high contrast, increase contrast, no blur support). */
export function GlassNote({ value }: { value: number }) {
  const key = useSyncExternalStore(subscribeEnv, envKey, () => "0001");
  const env: GlassEnv = { reducedTransparency: key[0] === "1", forcedColors: key[1] === "1", contrastMore: key[2] === "1", backdropFilter: key[3] === "1" };
  const why = glassOverride(value, glassTouched() || value !== GLASS_DEFAULT, env);
  return why ? (
    <p role="status" className="mx-5 mb-4 text-callout text-muted">
      {why}
    </p>
  ) : null;
}

/** A sample page behind a docked bar and a floating menu, drawn with the app's own glass classes. */
export function GlassPreview() {
  return (
    <figure className="mx-5 mb-5 overflow-hidden rounded-md border border-border">
      <figcaption className="border-b border-border bg-bg px-3.5 py-1.5 font-mono text-caption text-muted">
        preview · a panel over a page (code and long text never sit on glass)
      </figcaption>
      <div className="relative h-44 overflow-hidden bg-bg" aria-label="Glass preview" role="img">
        {/* The page behind: colour blocks and lines, so the blur has something to soften. */}
        <div aria-hidden className="absolute inset-0">
          <span className="absolute top-8 left-[6%] h-20 w-[34%] rounded-md bg-accent/70" />
          <span className="absolute top-14 left-[44%] h-24 w-[26%] rounded-md bg-ai/70" />
          <span className="absolute top-6 right-[4%] h-16 w-[22%] rounded-md bg-success/70" />
          <span className="absolute bottom-7 left-[12%] h-2 w-[60%] rounded-full bg-text/80" />
          <span className="absolute bottom-3 left-[12%] h-2 w-[44%] rounded-full bg-text/60" />
        </div>
        <div className="glass-base absolute inset-x-0 top-0 flex h-7 items-center gap-2 border-b border-border px-3 text-caption text-muted">
          <span className="size-2 rounded-full bg-error" aria-hidden />
          <span className="size-2 rounded-full bg-warning" aria-hidden />
          <span className="size-2 rounded-full bg-success" aria-hidden />
          <span className="ml-2 text-text">Docked bar</span>
        </div>
        <div className="glass-popover absolute right-[8%] bottom-5 w-52 rounded-md border border-border p-1 text-callout text-text">
          <p className="px-2.5 py-1.5 font-medium">Floating menu</p>
          <p className="rounded-sm px-2.5 py-1.5 text-muted">Explain this finding</p>
          <p className="rounded-sm px-2.5 py-1.5 text-muted">Suggest a fix</p>
        </div>
      </div>
    </figure>
  );
}
