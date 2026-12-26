"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Gauge } from "lucide-react";
import * as api from "@/services/api";
import { cn } from "@/lib/cn";
import type { UsageLimits } from "@/lib/types";
import { lowestWindow, resetsAt } from "@/components/settings/UsageLimits";
import { useApp } from "@/store/app";

const POLL = 2 * 60_000;

/** A small notice in the top bar when a usage limit is at 10 % or less, linking to Settings → Usage and limits. Nothing
 * otherwise (and nothing when the limits can't be read: no made-up state). */
export function LimitNotice() {
  const user = useApp((s) => s.user);
  const [limits, setLimits] = useState<UsageLimits | null>(null);
  useEffect(() => {
    if (!user) return;
    let live = true;
    const ask = () => api.getUsageLimits().then((l) => live && setLimits(l), () => live && setLimits(null));
    void ask();
    const timer = setInterval(() => void ask(), POLL);
    window.addEventListener("focus", ask);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener("focus", ask);
    };
  }, [user]);

  const low = limits && lowestWindow(limits);
  if (!low || low.window.percentRemaining > 10) return null;
  const out = low.window.percentRemaining <= 0;
  const when = resetsAt(low.window.resetsAt);
  const short = out ? `${low.lane} limit used up` : `${low.lane}: ${Math.floor(low.window.percentRemaining)}% left`;
  // The accessible name starts with the visible words (label in name), then the detail.
  const full = `${short}. ${out ? `You've used your ${low.window.label} ${low.lane} limit` : `${low.window.percentRemaining}% of your ${low.window.label} ${low.lane} limit is left`}${when ? `; it resets at ${when}` : ""}. Open Usage and limits.`;
  return (
    <Link
      href="/settings?section=usage"
      aria-label={full}
      title={full}
      className={cn(
        "relative flex h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-full border border-error/40 bg-error/[.06] px-2.5 text-callout text-error transition-colors after:absolute hover:border-error/70",
        "max-sm:size-8 max-sm:justify-center max-sm:px-0 max-sm:after:-inset-1.5",
      )}
    >
      <Gauge size={14} className="shrink-0" aria-hidden />
      <span className="truncate max-sm:hidden">{short}</span>
    </Link>
  );
}
