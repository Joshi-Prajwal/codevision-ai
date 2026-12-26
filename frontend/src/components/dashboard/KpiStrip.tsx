"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { Sparkles } from "lucide-react";
import { CountUp as BaseCountUp, Skeleton } from "@/components/ui";
import type { DashboardStats } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";

// The counts count up the first time Home shows them in this session, never on a refresh, a poll or a later visit.
let counted = false;

function CountUp({ value, className }: { value: number; className?: string }) {
  const [first] = useState(() => !counted);
  useEffect(() => {
    counted = true;
  }, []);
  return <BaseCountUp value={value} animate={first} className={cn("text-title-1 font-medium", className)} />;
}

function Tile({ label, children, i }: { label: ReactNode; children: ReactNode; i: number }) {
  // (backwards fill: once it has entered, the tile's transform is free for the hover lift)
  return (
    <div style={{ animationDelay: `${i * 40}ms` }} className="lift flex animate-[rise_220ms_var(--ease-out)_backwards] flex-col gap-1.5 card rounded-lg border border-border px-4 py-3">
      <div className="flex items-center gap-1.75 text-callout font-medium text-muted">{label}</div>
      <div className="flex items-baseline justify-between gap-2">{children}</div>
    </div>
  );
}

const aside = "font-mono text-caption leading-none";

export function KpiStrip({ stats }: { stats: DashboardStats | null }) {
  const setPanel = useApp((s) => s.setPanel);

  if (!stats) {
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" role="status" aria-busy="true" aria-label="Loading summary">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="flex flex-col gap-3 card rounded-lg border border-border px-4.5 py-4">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-6.5 w-12" />
          </div>
        ))}
      </div>
    );
  }

  const delta = stats.openFindingsDelta;
  return (
    <section aria-label="Summary" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Tile i={0} label="Repositories">
        <CountUp value={stats.repositories} />
        <span className={cn(aside, "text-dim")}>+{stats.addedThisWeek} this week</span>
      </Tile>

      <Tile i={1} label="Open findings">
        <CountUp value={stats.openFindings} />
        {delta !== 0 && (
          <span className={cn(aside, delta < 0 ? "text-success" : "text-error")}>
            {delta < 0 ? "−" : "+"}
            {Math.abs(delta)} vs last wk
          </span>
        )}
      </Tile>

      <Tile
        i={2}
        label={
          <>
            <span className="size-1.5 rounded-full bg-sev-critical" aria-hidden />
            Critical
          </>
        }
      >
        <CountUp value={stats.critical} className="text-sev-critical" />
        <span className={cn(aside, "text-dim")}>
          {stats.criticalRepos} {stats.criticalRepos === 1 ? "repo" : "repos"}
        </span>
      </Tile>

      <Tile
        i={3}
        label={
          <>
            <Sparkles size={13} className="text-ai" aria-hidden />
            Fixes awaiting approval
          </>
        }
      >
        <CountUp value={stats.fixesAwaiting} />
        <Link
          href="/workspace"
          onClick={() => setPanel("ai", true)}
          className="rounded-xs text-callout font-medium text-ai transition-opacity hover:opacity-80"
        >
          Review →
        </Link>
      </Tile>
    </section>
  );
}
